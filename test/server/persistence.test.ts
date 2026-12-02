import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '../../src/shared/types.js';
import { TmuxBackend } from '../../src/server/sessions/tmux.js';
import { makeHarness, tmuxInstalled, waitFor, type Harness } from './helpers.js';

const repoRoot = join(import.meta.dirname, '..', '..');

describe('state persistence and adoption', () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it.skipIf(!tmuxInstalled)('re-adopts live tmux sessions after a server restart (new manager)', async () => {
    h = await makeHarness('tmux');
    const profileId = await h.createBashProfile();
    const s = await h.createSession(profileId, { title: 'survivor' });
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'export KEEP=alive; echo BEFORE_RESTART' });
    await waitFor(async () => (await h!.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.includes('BEFORE_RESTART')), 8000, 'pre-restart output');

    // output produced while the server is down must still reach the log after re-adoption (exactly once)
    await h.srv.close();
    spawnSync('tmux', ['-L', h.socket, 'send-keys', '-t', `=md-${s.id}:`, 'echo WHILE_DOWN', 'Enter']);
    await new Promise((r) => setTimeout(r, 300));
    await h.restart();

    const adopted = await waitFor(async () => {
      const x = await h!.session(s.id);
      return x && x.status !== 'ended' ? x : undefined;
    }, 8000, 'adopted session');
    expect(adopted.title).toBe('survivor');
    expect(adopted.backend).toBe('tmux');
    expect(adopted.profileId).toBe(profileId);
    expect(adopted.cwd).toBe(h.work);
    expect(adopted.origin).toBe('dashboard');

    // the shell kept its state across the restart, and the old log is still there
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo KEEP=$KEEP' });
    await waitFor(async () => (await h!.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.includes('KEEP=alive') && !l.includes('echo')), 8000, 'post-restart output');
    const lines: string[] = (await h.get(`/api/sessions/${s.id}/log`)).lines;
    expect(lines.some((l) => l.includes('BEFORE_RESTART'))).toBe(true);
    await waitFor(async () => (await h!.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.trim() === 'WHILE_DOWN'), 8000, 'output while down');
    const all: string[] = (await h.get(`/api/sessions/${s.id}/log`)).lines;
    expect(all.filter((l) => l.trim() === 'BEFORE_RESTART')).toHaveLength(1);
    expect(all.filter((l) => l.trim() === 'WHILE_DOWN')).toHaveLength(1);
    expect(all.filter((l) => l.trim() === 'KEEP=alive')).toHaveLength(1);

    // WS replay works on an adopted session
    const { connectWs } = await import('./helpers.js');
    const c = await connectWs(h);
    c.send({ t: 'attach', sessionId: s.id, cols: 100, rows: 30 });
    const replay = await c.waitFor((m): m is Extract<typeof m, { t: 'replay' }> => m.t === 'replay');
    expect(replay.data).toContain('BEFORE_RESTART');
    c.close();
    await h.api('DELETE', `/api/sessions/${s.id}`);
  }, 40000);

  it.skipIf(!tmuxInstalled)('adopts sessions created outside the server (manydeck run path) via poll and /api/register', async () => {
    h = await makeHarness('tmux');
    const profileId = await h.createBashProfile();
    const ext = new TmuxBackend(h.socket);
    await ext.create({
      id: 'ab12cd',
      profileId,
      title: 'from-terminal',
      cwd: h.work,
      origin: 'terminal',
      command: 'bash',
      args: ['--norc', '--noprofile'],
      env: { MANYDECK_SESSION_ID: 'ab12cd', PS1: 'PROMPT> ' },
      cols: 100,
      rows: 30,
    });
    const s = await waitFor(async () => h!.session('ab12cd'), 8000, 'poll adoption');
    expect(s).toMatchObject({ origin: 'terminal', title: 'from-terminal', profileId, cwd: h.work, backend: 'tmux' });

    // register path: immediate adoption
    await ext.create({ id: 'ef34ab', profileId, title: 'reg', cwd: h.work, origin: 'terminal', command: 'bash', args: ['--norc'], env: { MANYDECK_SESSION_ID: 'ef34ab' }, cols: 80, rows: 24 });
    const reg = await fetch(`${h.base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-manydeck-hook': h.srv.hookSecret }, body: JSON.stringify({ sessionId: 'ef34ab' }) });
    expect(reg.status).toBe(200);
    expect((await reg.json()).ok).toBe(true);
    expect((await h.session('ef34ab'))?.origin).toBe('terminal');
    const bad = await fetch(`${h.base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-manydeck-hook': h.srv.hookSecret }, body: JSON.stringify({ sessionId: 'nosuch' }) });
    expect((await bad.json()).ok).toBe(false);

    // full control over the adopted session
    await h.api('POST', '/api/sessions/ab12cd/input', { text: 'echo ADOPTED_OK' });
    await waitFor(async () => (await h!.get('/api/sessions/ab12cd/log')).lines.some((l: string) => l.trim() === 'ADOPTED_OK'), 8000, 'adopted input');
    await ext.dispose();
  }, 40000);

  it.skipIf(!tmuxInstalled)('a tmux session killed externally is marked ended', async () => {
    h = await makeHarness('tmux');
    const profileId = await h.createBashProfile();
    const s = await h.createSession(profileId);
    spawnSync('tmux', ['-L', h.socket, 'kill-session', '-t', `=md-${s.id}`]);
    const ended = await waitFor(async () => {
      const x = await h!.session(s.id);
      return x?.status === 'ended' ? x : undefined;
    }, 10000, 'external kill detected');
    expect(ended.statusReason).toBeTruthy();
  }, 30000);

  it.skipIf(!tmuxInstalled)('manydeck run CLI creates a tracked tmux session that the server adopts', async () => {
    h = await makeHarness('tmux');
    const profileId = await h.createBashProfile();
    h.srv.config.flush();
    const r = spawnSync(join(repoRoot, 'node_modules', '.bin', 'tsx'), [join(repoRoot, 'src/server/cli.ts'), 'run', profileId, '--', '-c', 'echo RUN_VIA_CLI; sleep 30'], {
      cwd: h.work,
      env: {
        ...process.env,
        MANYDECK_HOME: h.mdHome,
        MANYDECK_FAKE_HOME: h.home,
        MANYDECK_TMUX_SOCKET: h.socket,
      },
      timeout: 30000,
      encoding: 'utf8',
    });
    // attach fails without a TTY (expected in tests) but the session must exist and be adopted
    void r;
    const s = await waitFor(async () => {
      const st = await h!.get('/api/state');
      return (st.sessions as Session[]).find((x) => x.origin === 'terminal');
    }, 10000, 'CLI-created session adopted');
    expect(s.profileId).toBe(profileId);
    expect(s.cwd).toBe(h.work);
    await waitFor(async () => (await h!.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.trim() === 'RUN_VIA_CLI'), 8000, 'cli session output');
  }, 60000);

  it('pty sessions are ended after a restart but their record and log remain', async () => {
    h = await makeHarness('pty');
    const profileId = await h.createBashProfile();
    const s = await h.createSession(profileId, { title: 'ptyrec' });
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo PTY_PERSIST' });
    await waitFor(async () => (await h!.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.trim() === 'PTY_PERSIST'), 8000, 'output');
    await h.restart();
    const after = await h.session(s.id);
    expect(after).toMatchObject({ title: 'ptyrec', status: 'ended', backend: 'pty' });
    expect((await h.get(`/api/sessions/${s.id}/log`)).lines.some((l: string) => l.trim() === 'PTY_PERSIST')).toBe(true);
    // ended session replay comes from the log
    const { connectWs } = await import('./helpers.js');
    const c = await connectWs(h);
    c.send({ t: 'attach', sessionId: s.id, cols: 80, rows: 24 });
    const replay = await c.waitFor((m): m is Extract<typeof m, { t: 'replay' }> => m.t === 'replay');
    expect(replay.data).toContain('PTY_PERSIST');
    c.close();
  }, 30000);

  it('state.json is written with session metadata', async () => {
    h = await makeHarness('pty');
    const profileId = await h.createBashProfile();
    const s = await h.createSession(profileId);
    const { readFileSync } = await import('node:fs');
    await waitFor(() => {
      try {
        return (JSON.parse(readFileSync(join(h!.mdHome, 'state.json'), 'utf8')).sessions as Session[]).some((x) => x.id === s.id);
      } catch {
        return false;
      }
    }, 5000, 'state.json');
  }, 20000);
});
