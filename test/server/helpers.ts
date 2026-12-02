import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import type { ClientMsg, ServerMsg, Session } from '../../src/shared/types.js';
import { startServer, type RunningServer, type ServerOptions } from '../../src/server/server.js';

export const tmuxInstalled = ((): boolean => {
  if (process.platform === 'win32') return false;
  return spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
})();

export async function waitFor<T>(fn: () => T | Promise<T> | undefined | false | null, timeoutMs = 8000, label = 'condition'): Promise<T> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}${last ? ` (last error: ${String(last)})` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

export interface Harness {
  srv: RunningServer;
  mdHome: string;
  home: string;
  socket: string;
  tmpRoot: string;
  work: string;
  base: string;
  headers: Record<string, string>;
  api<T = any>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<{ status: number; body: T }>;
  get<T = any>(path: string): Promise<T>;
  createBashProfile(): Promise<string>;
  createSession(profileId: string, extra?: Record<string, unknown>): Promise<Session>;
  session(id: string): Promise<Session | undefined>;
  restart(opts?: Partial<ServerOptions>): Promise<void>;
  cleanup(): Promise<void>;
}

export async function makeHarness(backend: 'pty' | 'tmux' | 'auto', opts: Partial<ServerOptions> & { tmpRoot?: string; socket?: string } = {}): Promise<Harness> {
  // realpath: on macOS tmpdir() is under the /var symlink, and tmux reports the resolved cwd
  const tmpRoot = opts.tmpRoot ?? realpathSync(mkdtempSync(join(tmpdir(), 'mdtest-')));
  const mdHome = join(tmpRoot, 'mdhome');
  const home = join(tmpRoot, 'home');
  const work = join(tmpRoot, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const socket = opts.socket ?? `mdtest-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const baseOpts: ServerOptions = {
    mdHome,
    home,
    tmuxSocket: socket,
    backend,
    discoveryEnv: { PATH: '' }, // no tool discovery from the real PATH
    pollMs: 300,
    ...opts,
  };
  const h: Harness = {
    srv: await startServer(baseOpts),
    mdHome,
    home,
    socket,
    tmpRoot,
    work,
    base: '',
    headers: {},
    async api(method, path, body, extra) {
      const r = await fetch(h.base + path, {
        method,
        headers: { ...h.headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extra },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let parsed: unknown = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        /* keep text */
      }
      return { status: r.status, body: parsed as any };
    },
    async get(path) {
      const r = await h.api('GET', path);
      if (r.status !== 200) throw new Error(`GET ${path} -> ${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    },
    async createBashProfile() {
      const r = await h.api('POST', '/api/profiles', {
        name: 'Test Bash',
        command: 'bash',
        args: ['--norc', '--noprofile'],
        tool: 'custom',
        env: { PS1: 'PROMPT> ' },
      });
      if (r.status !== 201) throw new Error(`profile create failed ${r.status}`);
      return r.body.id as string;
    },
    async createSession(profileId, extra = {}) {
      const r = await h.api('POST', '/api/sessions', { profileId, cwd: h.work, ...extra });
      if (r.status !== 201) throw new Error(`session create failed ${r.status} ${JSON.stringify(r.body)}`);
      return (r.body as Session[])[0]!;
    },
    async session(id) {
      const st = await h.get('/api/state');
      return (st.sessions as Session[]).find((s) => s.id === id);
    },
    async restart(o = {}) {
      await h.srv.close();
      h.srv = await startServer({ ...baseOpts, ...o });
      wire();
    },
    async cleanup() {
      try {
        await h.srv.close();
      } catch {
        /* ignore */
      }
      spawnSync('tmux', ['-L', socket, 'kill-server'], { stdio: 'ignore' });
      if (typeof process.getuid === 'function') rmSync(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, socket), { force: true });
      try {
        // Windows: a folder stays locked until the session processes that had it as cwd are really gone
        rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (e) {
        console.warn(`[test] could not remove ${tmpRoot}: ${(e as Error).message}`);
      }
    },
  };
  const wire = (): void => {
    h.base = `http://127.0.0.1:${h.srv.port}`;
    h.headers = { authorization: `Bearer ${h.srv.token}` };
  };
  wire();
  return h;
}

export interface WsClient {
  ws: WebSocket;
  msgs: ServerMsg[];
  send(m: ClientMsg): void;
  waitFor<T extends ServerMsg>(pred: (m: ServerMsg) => m is T, timeoutMs?: number): Promise<T>;
  waitForAny(pred: (m: ServerMsg) => boolean, timeoutMs?: number): Promise<ServerMsg>;
  outputFor(sessionId: string): string;
  close(): void;
}

export async function connectWs(h: Harness): Promise<WsClient> {
  const ws = new WebSocket(`ws://127.0.0.1:${h.srv.port}/ws?token=${h.srv.token}`);
  const msgs: ServerMsg[] = [];
  ws.on('message', (d) => msgs.push(JSON.parse(d.toString()) as ServerMsg));
  await new Promise<void>((res, rej) => {
    ws.once('open', () => res());
    ws.once('error', rej);
  });
  const c: WsClient = {
    ws,
    msgs,
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor: ((pred: (m: ServerMsg) => boolean, t = 8000) => waitFor(() => msgs.find(pred), t, 'ws message')) as WsClient['waitFor'],
    waitForAny: (pred, t = 8000) => waitFor(() => msgs.find(pred), t, 'ws message'),
    outputFor: (id) =>
      msgs
        .filter((m) => (m.t === 'output' || m.t === 'replay') && m.sessionId === id)
        .map((m) => (m as { data: string }).data)
        .join(''),
    close: () => ws.close(),
  };
  return c;
}
