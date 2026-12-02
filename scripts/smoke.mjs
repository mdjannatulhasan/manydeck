// Cross-platform smoke test of the BUILT server (dist/). Uses temp dirs for everything:
// never touches the real ~/.manydeck, ~/.claude or rc files.
//
// Starts the server with the pty backend, creates a session running cmd.exe (Windows) or bash
// (elsewhere) via REST, sends `echo hello`, waits for "hello" in the session log, then stops the server.
// Usage: node scripts/smoke.mjs   (run `npm run build` first)
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cli = join(root, 'dist', 'server', 'cli.js');
if (!existsSync(cli)) {
  console.error('dist/server/cli.js not found; run `npm run build` first');
  process.exit(2);
}

const win = process.platform === 'win32';
const tmp = mkdtempSync(join(tmpdir(), 'manydeck-smoke-'));
const env = {
  ...process.env,
  MANYDECK_HOME: join(tmp, 'mdhome'),
  MANYDECK_FAKE_HOME: join(tmp, 'home'),
  MANYDECK_TMUX_SOCKET: `smoke-${process.pid}`,
  MANYDECK_BACKEND: 'pty',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child;
let output = '';
let lastLog;

async function cleanup(code) {
  try {
    if (child && child.exitCode === null) {
      child.kill();
      await sleep(300);
    }
  } catch {
    /* ignore */
  }
  try {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* ignore */
  }
  process.exit(code);
}

function fail(msg) {
  console.error('SMOKE FAILED: ' + msg);
  if (output) console.error('--- server output ---\n' + output);
  if (lastLog) console.error('--- session log ---\n' + JSON.stringify(lastLog.slice(-30), null, 1));
  return cleanup(1);
}

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + label);
    await sleep(200);
  }
}

try {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(env.MANYDECK_FAKE_HOME, { recursive: true });
  child = spawn(process.execPath, [cli, 'start', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));

  const url = await waitFor(async () => output.match(/running at (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/)?.[1], 20000, 'server URL');
  const u = new URL(url);
  const base = u.origin;
  const auth = { authorization: 'Bearer ' + u.searchParams.get('token'), 'content-type': 'application/json' };
  const api = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${text}`);
    return text ? JSON.parse(text) : undefined;
  };
  console.log('server up at ' + base);

  const html = await (await fetch(base + '/', { headers: auth })).text();
  if (!/<div id="root"|<script/.test(html)) throw new Error('web UI index.html not served');

  const state = await api('GET', '/api/state');
  console.log(`state ok (version ${state.version}, tmuxAvailable=${state.tmuxAvailable})`);

  const command = win ? 'cmd.exe' : 'bash';
  const profile = await api('POST', '/api/profiles', { name: 'Smoke', command, args: win ? [] : ['--norc', '--noprofile'], tool: 'custom' });
  const [session] = await api('POST', '/api/sessions', { profileId: profile.id, cwd: tmp, title: 'smoke' });
  console.log(`session ${session.id} created (${command})`);

  await sleep(win ? 1500 : 500);
  await api('POST', `/api/sessions/${session.id}/input`, { text: 'echo hello', submit: true });
  await waitFor(
    async () => {
      const { lines } = await api('GET', `/api/sessions/${session.id}/log?tail=0`);
      lastLog = lines;
      // the typed command echoes "echo hello"; the output line is exactly "hello"
      return lines.some((l) => l.trim() === 'hello');
    },
    15000,
    'output line "hello" in the session log',
  );
  console.log('log contains "hello"');

  await api('DELETE', `/api/sessions/${session.id}`);
  const stop = spawn(process.execPath, [cli, 'stop'], { env, stdio: 'inherit' });
  await new Promise((r) => stop.on('exit', r));
  await waitFor(async () => child.exitCode !== null, 10000, 'server exit');
  console.log('SMOKE OK');
  await cleanup(0);
} catch (e) {
  await fail(e instanceof Error ? e.message : String(e));
}
