#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import { installShellWrap, uninstallShellWrap } from '../core/index.js';
import type { Profile } from '../shared/types.js';
import { ProfileService } from './profiles.js';
import { pidAlive, readServerInfo, startServer, packageVersion } from './server.js';
import { TmuxBackend, tmuxAvailable, tmuxSocketName } from './sessions/tmux.js';
import { ConfigStore } from './store.js';
import { renderUnicodeCompact } from 'uqr';
import { disableRemote, enableRemote, readRemote, type RemoteConfig } from './remote.js';
import { cleanEnv, errMsg, mdPaths, resolveCommand, resolveMdHome, shortId, userHome, sleep } from './util.js';

const HELP = `manydeck ${packageVersion()} - one dashboard for all your AI coding agent sessions

Usage:
  manydeck [start] [--port <n>] [--no-open]   start the dashboard (or open the running one)
  manydeck run <profileId> [-- args...]       run a profile in this terminal, tracked by the dashboard
  manydeck profiles                           list discovered profiles
  manydeck shell install|uninstall            add/remove alias wrappers in your shell rc files
  manydeck hooks install|uninstall [profile]  add/remove Claude Code hooks
  manydeck stop                               stop the running server (tmux sessions keep running)
  manydeck remote on|off|status [--port <n>]  open the dashboard to your other devices over Tailscale (private)
`;

async function loadProfiles(): Promise<{ service: ProfileService; config: ConfigStore; mdHome: string; home: string }> {
  const mdHome = resolveMdHome();
  const home = userHome();
  const config = new ConfigStore(mdPaths(mdHome).config);
  const service = new ProfileService(config, { mdHome, home });
  await service.rescan();
  return { service, config, mdHome, home };
}

async function ping(port: number, token: string): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1500),
    });
    return r.ok;
  } catch {
    return false;
  }
}

async function openUrl(url: string): Promise<void> {
  try {
    const { default: open } = await import('open');
    await open(url);
  } catch (e) {
    console.error(`could not open a browser (${errMsg(e)}); open the URL manually`);
  }
}

function parseFlags(argv: string[]): { port?: number; noOpen: boolean; rest: string[] } {
  let port: number | undefined;
  let noOpen = false;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--no-open') noOpen = true;
    else if (a === '--port') port = Number(argv[++i]);
    else if (a.startsWith('--port=')) port = Number(a.slice(7));
    else rest.push(a);
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    console.error('invalid --port');
    process.exit(2);
  }
  return { port, noOpen, rest };
}

async function cmdStart(argv: string[]): Promise<void> {
  const { port, noOpen } = parseFlags(argv);
  const mdHome = resolveMdHome();
  const existing = readServerInfo(mdHome);
  if (existing && pidAlive(existing.pid) && (await ping(existing.port, existing.token))) {
    const url = `http://127.0.0.1:${existing.port}/?token=${existing.token}`;
    console.log(`manydeck is already running: ${url}`);
    if (!noOpen) await openUrl(url);
    return;
  }
  let shuttingDown = false;
  const srv = await startServer({
    port,
    onShutdown: () => void shutdown(),
  });
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await srv.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGHUP', () => void shutdown());
  console.log(`manydeck ${packageVersion()} running at ${srv.url}`);
  const remote = readRemote(srv.mdHome);
  if (remote) console.log(`From your other devices (Tailscale): ${remote.origin}/?token=${remote.token}`);
  console.log('Press Ctrl+C to stop (tmux sessions keep running).');
  if (!noOpen) await openUrl(srv.url);
}

function findProfile(list: Profile[], key: string): Profile | undefined {
  const k = key.toLowerCase();
  return list.find((p) => p.id === key) ?? list.find((p) => p.aliasName?.toLowerCase() === k || p.name.toLowerCase() === k);
}

async function cmdRun(argv: string[]): Promise<void> {
  const dd = argv.indexOf('--');
  const head = dd >= 0 ? argv.slice(0, dd) : argv;
  const extra = dd >= 0 ? argv.slice(dd + 1) : head.slice(1);
  const key = head[0];
  if (!key) {
    console.error('usage: manydeck run <profileId> [-- args...]');
    process.exit(2);
  }
  const { service, mdHome } = await loadProfiles();
  const list = service.list();
  const profile = findProfile(list, key);
  if (!profile) {
    console.error(`unknown profile "${key}". Known: ${list.map((p) => p.id).join(', ') || '(none)'}`);
    process.exit(2);
  }
  const args = [...profile.args, ...extra];
  const cwd = process.cwd();
  const id = shortId();
  const env = { ...profile.env, MANYDECK_SESSION_ID: id, MANYDECK_HOME: mdHome };

  if (await tmuxAvailable()) {
    const socket = tmuxSocketName();
    const tmux = new TmuxBackend(socket, mdPaths(mdHome).logs);
    try {
      await tmux.create({
        id,
        profileId: profile.id,
        title: basename(cwd) || profile.name,
        cwd,
        origin: 'terminal',
        command: profile.command,
        args,
        env,
        cols: process.stdout.columns || 120,
        rows: process.stdout.rows || 32,
      });
    } catch (e) {
      console.error(`could not start tmux session: ${errMsg(e)}`);
      process.exit(1);
    }
    const info = readServerInfo(mdHome);
    if (info && pidAlive(info.pid)) {
      try {
        await fetch(`http://127.0.0.1:${info.port}/api/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-manydeck-hook': info.hookSecret },
          body: JSON.stringify({ sessionId: id }),
          signal: AbortSignal.timeout(1500),
        });
      } catch {
        /* server will adopt it on its next poll */
      }
    }
    const attachEnv = cleanEnv(process.env as Record<string, string | undefined>);
    delete attachEnv.TMUX;
    const r = spawnSync('tmux', ['-L', socket, 'attach-session', '-t', `=md-${id}`], { stdio: 'inherit', env: attachEnv });
    process.exit(r.status ?? 0);
  }

  // No tmux: run directly, tracked by hooks only.
  const childEnv = cleanEnv({ ...process.env, ...env });
  const resolved = resolveCommand(profile.command, { env: childEnv }) ?? profile.command;
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved);
  const child = spawn(resolved, args, { stdio: 'inherit', env: childEnv, cwd, shell: needsShell });
  child.on('error', (e) => {
    console.error(`could not run ${profile.command}: ${errMsg(e)}`);
    process.exit(127);
  });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

async function cmdProfiles(): Promise<void> {
  const { service } = await loadProfiles();
  const list = service.list();
  if (!list.length) {
    console.log('No profiles found. Add one in the dashboard (Settings) or install an agent CLI.');
    return;
  }
  for (const p of list) {
    const hooks = p.tool === 'claude' ? (p.hooksInstalled ? ' hooks:on' : ' hooks:off') : '';
    console.log(`${p.id.padEnd(24)} ${p.tool.padEnd(12)} ${p.command} ${p.args.join(' ')}${hooks}${p.hidden ? ' (hidden)' : ''}`);
  }
}

async function cmdShell(argv: string[]): Promise<void> {
  const sub = argv[0];
  const { service, config, mdHome, home } = await loadProfiles();
  if (sub === 'install') {
    const { files } = await installShellWrap(service.list(), { home, mdHome, platform: process.platform });
    config.data.settings.shellWrapInstalled = true;
    config.data.settings.autoInstallShellWrap = true;
    config.flush();
    console.log('Installed shell wrappers:\n' + files.map((f) => '  ' + f).join('\n') + '\nOpen a new terminal for it to take effect.');
  } else if (sub === 'uninstall') {
    const { files } = await uninstallShellWrap({ home, mdHome, platform: process.platform });
    config.data.settings.shellWrapInstalled = false;
    config.data.settings.autoInstallShellWrap = false;
    config.flush();
    console.log('Removed shell wrappers from:\n' + files.map((f) => '  ' + f).join('\n'));
  } else {
    console.error('usage: manydeck shell install|uninstall');
    process.exit(2);
  }
}

async function cmdHooks(argv: string[]): Promise<void> {
  const sub = argv[0];
  if (sub !== 'install' && sub !== 'uninstall') {
    console.error('usage: manydeck hooks install|uninstall [profileId]');
    process.exit(2);
  }
  const { service } = await loadProfiles();
  const targets = argv[1] ? [argv[1]] : service.list().filter((p) => p.tool === 'claude' && !p.hidden).map((p) => p.id);
  if (!targets.length) console.log('No Claude profiles found.');
  for (const id of targets) {
    try {
      if (sub === 'install') await service.installHooks(id);
      else await service.uninstallHooks(id);
      console.log(`${sub === 'install' ? 'installed hooks on' : 'removed hooks from'} ${id}`);
    } catch (e) {
      console.error(`${id}: ${errMsg(e)}`);
    }
  }
}

async function cmdStop(): Promise<void> {
  const mdHome = resolveMdHome();
  const info = readServerInfo(mdHome);
  if (!info || !pidAlive(info.pid)) {
    console.log('manydeck is not running.');
    return;
  }
  try {
    await fetch(`http://127.0.0.1:${info.port}/api/shutdown`, {
      method: 'POST',
      headers: { authorization: `Bearer ${info.token}` },
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    /* fall through to signal */
  }
  for (let i = 0; i < 30 && pidAlive(info.pid); i++) await sleep(100);
  if (pidAlive(info.pid)) {
    try {
      process.kill(info.pid);
    } catch {
      /* ignore */
    }
  }
  console.log('manydeck stopped.');
}

/** The link with its token, and a QR code of it to scan with the phone camera (the token never passes through a chat app). */
function printRemoteLink(r: RemoteConfig): void {
  const link = `${r.origin}/?token=${r.token}`;
  console.log(`Open on your phone or laptop (Tailscale on, same account), or scan the code:\n  ${link}\n`);
  console.log(renderUnicodeCompact(link));
}

async function cmdRemote(argv: string[]): Promise<void> {
  const { port, rest } = parseFlags(argv);
  const sub = rest[0] ?? 'status';
  const mdHome = resolveMdHome();
  const running = readServerInfo(mdHome);
  const live = running && pidAlive(running.pid) ? running : undefined;
  if (sub === 'on') {
    const r = enableRemote(mdHome, port);
    console.log(`Remote access on, private to devices signed into your Tailscale account.`);
    printRemoteLink(r);
    if (live && (live.port !== r.port || live.token !== r.token)) console.log('Restart the dashboard for it to take effect: manydeck stop && manydeck');
  } else if (sub === 'off') {
    disableRemote(mdHome);
    console.log('Remote access off.' + (live ? ' Restart the dashboard (manydeck stop && manydeck) to drop the fixed port and token.' : ''));
  } else if (sub === 'status') {
    const r = readRemote(mdHome);
    if (r) printRemoteLink(r);
    else console.log('Remote access off. Turn on with: manydeck remote on');
  } else {
    console.error('usage: manydeck remote on|off|status [--port <n>]');
    process.exit(2);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  switch (cmd) {
    case undefined:
      return cmdStart([]);
    case 'start':
      return cmdStart(argv.slice(1));
    case 'run':
      return cmdRun(argv.slice(1));
    case 'profiles':
      return cmdProfiles();
    case 'shell':
      return cmdShell(argv.slice(1));
    case 'hooks':
      return cmdHooks(argv.slice(1));
    case 'stop':
      return cmdStop();
    case 'remote':
      return cmdRemote(argv.slice(1));
    case '--version':
    case '-v':
      console.log(packageVersion());
      return;
    case '--help':
    case '-h':
    case 'help':
      console.log(HELP);
      return;
    default:
      if (cmd.startsWith('--')) return cmdStart(argv);
      console.error(`unknown command: ${cmd}\n\n${HELP}`);
      process.exit(2);
  }
}

main().catch((e) => {
  console.error(errMsg(e));
  process.exit(1);
});
