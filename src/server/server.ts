import { createServer, type Server } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { codexRolloutBusy, ensureHookScript, findCodexRollout, installShellWrap, listClaudeLiveSessions } from '../core/index.js';
import type { ServerMsg } from '../shared/types.js';
import { createApp, type AppDeps } from './app.js';
import { ProfileService } from './profiles.js';
import { PtyBackend } from './sessions/pty.js';
import { SessionManager, type ExternalInfo } from './sessions/manager.js';
import { createProcScanner } from './procscan.js';
import { TmuxBackend, tmuxAvailable, tmuxSocketName } from './sessions/tmux.js';
import { ConfigStore, readJson, StateStore, writeJsonAtomic } from './store.js';
import { mdPaths, randomToken, resolveMdHome, userHome, errMsg } from './util.js';
import { attachWebSocket, type WsHub } from './ws.js';
import { readRemote } from './remote.js';

export interface ServerOptions {
  port?: number;
  mdHome?: string;
  /** Home dir used for profile discovery, hooks and shell wrappers (tests pass a temp dir). */
  home?: string;
  tmuxSocket?: string;
  backend?: 'auto' | 'tmux' | 'pty';
  staticDir?: string;
  discoveryEnv?: NodeJS.ProcessEnv;
  /** Extra allowed browser origins (dev servers), also via env MANYDECK_DEV_ORIGINS (comma separated). */
  extraOrigins?: string[];
  onShutdown?: () => void;
  pollMs?: number;
  skipAutoHooks?: boolean;
}

export interface RunningServer {
  port: number;
  token: string;
  hookSecret: string;
  url: string;
  mdHome: string;
  manager: SessionManager;
  profiles: ProfileService;
  config: ConfigStore;
  http: Server;
  close(): Promise<void>;
}

export interface ServerInfo {
  port: number;
  token: string;
  hookSecret: string;
  pid: number;
}

export function packageVersion(): string {
  try {
    const p = fileURLToPath(new URL('../../package.json', import.meta.url));
    return (JSON.parse(readFileSync(p, 'utf8')) as { version?: string }).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function defaultStaticDir(): string {
  // src/server or dist/server -> <root>/dist/web
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'dist', 'web');
}

export function readServerInfo(mdHome: string): ServerInfo | undefined {
  const info = readJson<ServerInfo>(mdPaths(mdHome).server);
  if (!info || typeof info.port !== 'number' || typeof info.token !== 'string') return undefined;
  return info;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const mdHome = opts.mdHome ?? resolveMdHome();
  const home = opts.home ?? userHome();
  const paths = mdPaths(mdHome);
  mkdirSync(paths.logs, { recursive: true });

  const config = new ConfigStore(paths.config);
  const state = new StateStore(paths.state);
  const profiles = new ProfileService(config, { mdHome, home, discoveryEnv: opts.discoveryEnv });

  try {
    await ensureHookScript(mdHome);
  } catch (e) {
    console.error('[manydeck] could not write hook script:', errMsg(e));
  }
  await profiles.rescan();
  if (config.data.settings.autoInstallHooks && !opts.skipAutoHooks) {
    try {
      await profiles.autoInstall();
    } catch (e) {
      console.error('[manydeck] auto hook install failed:', errMsg(e));
    }
  }
  // alias wrap: installed once automatically, so agents started in any terminal are tracked without a manual step
  const settings = config.data.settings;
  if (settings.autoInstallShellWrap && !settings.shellWrapInstalled && !opts.skipAutoHooks) {
    try {
      const { files } = await installShellWrap(profiles.list(), { home, mdHome, platform: process.platform });
      settings.shellWrapInstalled = true;
      config.save();
      console.log('[manydeck] installed shell alias wrappers (undo: manydeck shell uninstall):\n' + files.map((f) => '  ' + f).join('\n'));
    } catch (e) {
      console.error('[manydeck] auto shell wrap install failed:', errMsg(e));
    }
  }

  const mode = opts.backend ?? ((process.env.MANYDECK_BACKEND as 'auto' | 'tmux' | 'pty' | undefined) || 'auto');
  const installed = await tmuxAvailable();
  const useTmux = installed && mode !== 'pty';
  const tmux = useTmux ? new TmuxBackend(opts.tmuxSocket ?? tmuxSocketName(), paths.logs) : undefined;
  const pty = new PtyBackend();

  const claudeProfileFor = (dir: string) => {
    const mine = profiles.list().filter((p) => p.tool === 'claude' && resolve(profiles.claudeDir(p)) === dir);
    return mine.find((p) => !p.hidden) ?? mine[0];
  };
  // codex pid -> its rollout file; looked up again at most every 10 s while none is found (no prompt sent yet)
  const rollouts = new Map<number, { file?: string; toolSessionId?: string; at: number }>();
  const codexRollout = async (pid: number, codexHome: string, cwd: string) => {
    const hit = rollouts.get(pid);
    if (hit?.file) return { file: hit.file, toolSessionId: hit.toolSessionId! };
    if (hit && Date.now() - hit.at < 10000) return undefined;
    const taken = new Set([...rollouts.values()].flatMap((r) => (r.file ? [r.file] : [])));
    const found = await findCodexRollout(codexHome, cwd, taken);
    if (rollouts.size > 200) rollouts.clear();
    rollouts.set(pid, { ...found, at: Date.now() });
    return found;
  };
  const scanProcs = createProcScanner(['codex', 'gemini', 'aider', 'opencode', 'cursor-agent']);
  const manager = new SessionManager({
    paths,
    tmux,
    pty,
    preferred: useTmux ? 'tmux' : 'pty',
    state,
    getProfile: (id) => profiles.get(id),
    // <configDir>/projects/<cwd-slug>/<session>.jsonl
    profileForTranscript: (file) => claudeProfileFor(dirname(dirname(dirname(file)))),
    claudeContextWindow: (profileId) => {
      const p = profiles.get(profileId);
      if (!p || p.tool !== 'claude') return undefined;
      try {
        const model = (JSON.parse(readFileSync(join(profiles.claudeDir(p), 'settings.json'), 'utf8')) as { model?: unknown }).model;
        return typeof model === 'string' && /\[1m\]/i.test(model) ? 1_000_000 : undefined;
      } catch {
        return undefined;
      }
    },
    listExternal: async () => {
      const dirs = new Set(profiles.list().filter((p) => p.tool === 'claude').map((p) => resolve(profiles.claudeDir(p))));
      const out: ExternalInfo[] = [];
      for (const dir of dirs) {
        const profileId = claudeProfileFor(dir)?.id ?? '';
        for (const s of await listClaudeLiveSessions(dir)) out.push({ ...s, key: s.toolSessionId, profileId });
      }
      // every other known tool: no hooks or registry, so look for its processes
      const others = profiles.list().filter((p) => p.tool !== 'claude' && p.tool !== 'custom');
      for (const proc of others.length ? await scanProcs() : []) {
        const mine = others.filter((p) => p.tool === proc.tool);
        const profile = mine.find((p) => !p.hidden) ?? mine[0];
        if (!profile) continue;
        const info: ExternalInfo = { key: `pid-${proc.pid}`, profileId: profile.id, cwd: proc.cwd, name: basename(proc.cwd) || profile.name };
        if (proc.tool === 'codex' && proc.cwd) {
          // Codex writes a transcript with turn markers: pair the process with it for chat and working/idle status
          try {
            const roll = await codexRollout(proc.pid, profile.env.CODEX_HOME ?? join(home, '.codex'), proc.cwd);
            if (roll) Object.assign(info, { toolSessionId: roll.toolSessionId, transcriptPath: roll.file, busy: await codexRolloutBusy(roll.file), pollStatus: true });
          } catch (e) {
            console.warn('[manydeck] codex transcript lookup failed:', errMsg(e));
          }
        }
        out.push(info);
      }
      return out;
    },
    onRecentCwd: (cwd) => config.addRecent(cwd),
    pollMs: opts.pollMs,
  });
  await manager.init();

  // remote access (manydeck remote on): one port and token across restarts, and the Tailscale address allowed
  const remote = readRemote(mdHome);
  const token = remote?.token ?? randomToken(24);
  const hookSecret = randomToken(24);
  let port = 0;
  let hub: WsHub | undefined;
  const extraOrigins = [
    ...(remote ? [remote.origin] : []),
    ...(opts.extraOrigins ?? []),
    ...(process.env.MANYDECK_DEV_ORIGINS ? process.env.MANYDECK_DEV_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean) : []),
  ];

  const deps: AppDeps = {
    version: packageVersion(),
    mdHome,
    home,
    token,
    hookSecret,
    tmuxInstalled: installed,
    config,
    profiles,
    manager,
    staticDir: opts.staticDir ?? defaultStaticDir(),
    broadcast: (msg: ServerMsg) => hub?.broadcast(msg),
    getPort: () => port,
    extraOrigins,
    onShutdown: opts.onShutdown,
  };

  const app = createApp(deps);
  const http = createServer(app);
  hub = attachWebSocket(http, () => deps);

  await new Promise<void>((res, rej) => {
    http.once('error', rej);
    http.listen(opts.port ?? remote?.port ?? 0, '127.0.0.1', () => res());
  });
  const addr = http.address();
  port = typeof addr === 'object' && addr ? addr.port : opts.port ?? 0;

  const info: ServerInfo = { port, token, hookSecret, pid: process.pid };
  writeJsonAtomic(paths.server, info, 0o600);
  try {
    chmodSync(paths.server, 0o600);
  } catch {
    /* best effort */
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    hub?.close();
    await new Promise<void>((res) => {
      http.close(() => res());
      http.closeAllConnections?.();
    });
    await manager.dispose();
    config.flush();
    const cur = readServerInfo(mdHome);
    if (cur && cur.pid === process.pid && existsSync(paths.server)) {
      try {
        rmSync(paths.server);
      } catch {
        /* ignore */
      }
    }
  };

  return {
    port,
    token,
    hookSecret,
    url: `http://127.0.0.1:${port}/?token=${token}`,
    mdHome,
    manager,
    profiles,
    config,
    http,
    close,
  };
}
