import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as http from 'node:http';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStatusDetector, ensureHookScript, stripAnsi } from '../../src/core/index.js';
import { rmrf, tmpDir, writeFile } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const agent = path.join(here, '..', 'fixtures', 'fake-agent.mjs');

let root: string;
beforeEach(async () => {
  root = await tmpDir();
});
afterEach(async () => {
  await rmrf(root);
});

function start(env: Record<string, string> = {}): { child: ChildProcessWithoutNullStreams; out: () => string; waitFor: (re: RegExp, ms?: number) => Promise<void>; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [agent], { env: { PATH: process.env.PATH ?? '', ...env } });
  let out = '';
  const listeners: Array<() => void> = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    out += d;
    listeners.slice().forEach((l) => l());
  });
  const exited = new Promise<number | null>((r) => child.on('close', r));
  const waitFor = (re: RegExp, ms = 8000) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (re.test(stripAnsi(out))) {
          clearTimeout(t);
          resolve();
          return true;
        }
        return false;
      };
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${re}; output so far:\n${stripAnsi(out)}`)), ms);
      if (!check()) listeners.push(() => check());
    });
  return { child, out: () => out, waitFor, exited };
}

describe('fake-agent', () => {
  it('prints banner, echoes, works with spinner, asks, exits', async () => {
    const a = start();
    await a.waitFor(/FakeAgent v1\.0 ready/);
    a.child.stdin.write('echo hello there\n');
    await a.waitFor(/hello there/);
    a.child.stdin.write('work 1\n');
    await a.waitFor(/Done\./);
    expect(a.out()).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Working/);
    a.child.stdin.write('ask\n');
    await a.waitFor(/Do you want to proceed\?\n❯ 1\. Yes\n {2}2\. No/);
    expect(stripAnsi(a.out())).not.toMatch(/Approved|Denied/);
    a.child.stdin.write('2');
    await a.waitFor(/Denied\./);
    a.child.stdin.write('bogus\n');
    await a.waitFor(/Unknown command: bogus/);
    a.child.stdin.write('exit\n');
    expect(await a.exited).toBe(0);
  });

  it('drives the status detector: working -> idle -> needs_input -> idle (real clock, no hooks)', async () => {
    const a = start();
    const d = createStatusDetector('claude');
    const seen: string[] = [];
    d.onChange((s) => seen.push(s));
    a.child.stdout.on('data', (c) => d.feed(String(c)));
    const timer = setInterval(() => d.tick(), 200);
    const until = (pred: () => boolean, ms = 12000) =>
      new Promise<void>((resolve, reject) => {
        const t0 = Date.now();
        const iv = setInterval(() => {
          if (pred()) {
            clearInterval(iv);
            resolve();
          } else if (Date.now() - t0 > ms) {
            clearInterval(iv);
            reject(new Error(`timeout; status=${d.status} seen=${seen.join(',')}`));
          }
        }, 50);
      });
    try {
      await a.waitFor(/ready/);
      await until(() => d.status === 'idle');
      d.onUserInput();
      a.child.stdin.write('work 3\n');
      await until(() => d.status === 'working');
      await until(() => d.status === 'idle');
      d.onUserInput();
      a.child.stdin.write('ask\n');
      await until(() => d.status === 'needs_input');
      expect(d.reason).toBe('Permission requested');
      d.onUserInput();
      a.child.stdin.write('1');
      await a.waitFor(/Approved\./);
      await until(() => d.status === 'idle');
      expect(seen).toEqual(['idle', 'working', 'idle', 'needs_input', 'idle']);
    } finally {
      clearInterval(timer);
      a.child.kill();
    }
  }, 40000);

  it('FAKE_AGENT_HOOKS=1 posts hook events through hook.cjs to a server', async () => {
    const mdHome = path.join(root, 'home');
    const script = await ensureHookScript(mdHome);
    const events: Array<{ sessionId?: string; event: string; payload: any }> = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        events.push(JSON.parse(b));
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    await writeFile(path.join(mdHome, 'server.json'), JSON.stringify({ port: (server.address() as any).port, token: 't', hookSecret: 'h', pid: process.pid }));
    const a = start({ FAKE_AGENT_HOOKS: '1', FAKE_AGENT_HOOK_CMD: script, MANYDECK_HOME: mdHome, MANYDECK_SESSION_ID: 'sess-9', FAKE_AGENT_SESSION_ID: 'claude-abc', FAKE_AGENT_TRANSCRIPT: '/t/x.jsonl' });
    await a.waitFor(/ready/);
    a.child.stdin.write('work 0.2\n');
    await a.waitFor(/Done\./);
    a.child.stdin.write('ask\n');
    await a.waitFor(/Do you want to proceed/);
    a.child.stdin.write('1');
    await a.waitFor(/Approved/);
    a.child.stdin.write('exit\n');
    await a.exited;
    server.close();
    expect(events.map((e) => e.event)).toEqual([
      'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop',
      'UserPromptSubmit', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd',
    ]);
    expect(events.every((e) => e.sessionId === 'sess-9')).toBe(true);
    expect(events[0]!.payload).toMatchObject({ session_id: 'claude-abc', transcript_path: '/t/x.jsonl', hook_event_name: 'SessionStart' });
    const notif = events.find((e) => e.event === 'Notification')!;
    expect(notif.payload).toMatchObject({ notification_type: 'permission_prompt', message: expect.stringContaining('permission') });

    // feed the same events to the detector
    const d = createStatusDetector('claude');
    const seen: string[] = [];
    d.onChange((s) => seen.push(s));
    events.forEach((e, i) => d.onHook({ event: e.event, payload: e.payload }, i * 100));
    const collapsed = seen.filter((s, i) => s !== seen[i - 1]);
    expect(collapsed).toEqual(['idle', 'working', 'idle', 'working', 'needs_input', 'idle', 'ended']);
  }, 30000);
});
