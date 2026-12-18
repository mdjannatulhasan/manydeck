import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Session } from '../../src/shared/types.js';
import { connectWs, makeHarness, tmuxInstalled, waitFor, type Harness } from './helpers.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const backends: Array<'pty' | 'tmux'> = tmuxInstalled ? ['pty', 'tmux'] : ['pty'];

describe.each(backends)('session lifecycle (%s backend)', (backend) => {
  let h: Harness;
  let profileId: string;

  beforeAll(async () => {
    h = await makeHarness(backend);
    profileId = await h.createBashProfile();
  }, 20000);
  afterAll(async () => {
    await h.cleanup();
  });

  const logLines = async (id: string): Promise<string[]> => (await h.get(`/api/sessions/${id}/log?tail=200`)).lines;
  const logHas = async (id: string, text: string): Promise<boolean> => (await logLines(id)).some((l) => l.includes(text));

  it('starts with zero real profiles and reports state', async () => {
    const st = await h.get('/api/state');
    expect(st.tmuxAvailable).toBe(tmuxInstalled);
    expect(st.home).toBe(h.home);
    expect(st.settings.autoInstallHooks).toBe(true);
    expect(Array.isArray(st.sessions)).toBe(true);
  });

  it('creates a session, sends input, reads the log, then kills it', async () => {
    const s = await h.createSession(profileId, { title: 'lifecycle' });
    expect(s.backend).toBe(backend);
    expect(s.title).toBe('lifecycle');
    expect(s.origin).toBe('dashboard');
    expect(s.cwd).toBe(h.work);

    const r = await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo MARK_$((20+22))' });
    expect(r.status).toBe(200);
    await waitFor(async () => logHas(s.id, 'MARK_42'), 8000, 'MARK_42 in log');

    // env passed through: MANYDECK_SESSION_ID visible inside the session
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo SID=$MANYDECK_SESSION_ID' });
    await waitFor(async () => logHas(s.id, `SID=${s.id}`), 8000, 'session id env');

    // cwd is honoured
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'pwd' });
    // Git Bash on Windows prints /c/Users/... for C:\Users\..., so compare the last two folders there
    const tail = h.work.split(/[\\/]/).slice(-2).join('/');
    const isCwd = (l: string): boolean => l.trim() === h.work || (process.platform === 'win32' && l.trim().endsWith(tail));
    await waitFor(async () => (await logLines(s.id)).some(isCwd), 8000, 'pwd');

    const del = await h.api('DELETE', `/api/sessions/${s.id}`);
    expect(del.status).toBe(200);
    const after = await waitFor(async () => {
      const x = await h.session(s.id);
      return x?.status === 'ended' ? x : undefined;
    }, 8000, 'ended');
    expect(after.statusReason).toBeTruthy();

    // input to an ended session is a 409
    const r2 = await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'x' });
    expect(r2.status).toBe(409);

    // log survives; forget removes the record
    expect(await logHas(s.id, 'MARK_42')).toBe(true);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    expect(await h.session(s.id)).toBeUndefined();
    expect((await h.api('GET', `/api/sessions/${s.id}/log`)).status).toBe(404);
  }, 40000);

  it('creates N sessions and renames one', async () => {
    const list = await h.api('POST', '/api/sessions', { profileId, cwd: h.work, count: 2, title: 'multi' });
    expect(list.status).toBe(201);
    const sessions = list.body as Session[];
    expect(sessions.map((s) => s.title)).toEqual(['multi 1', 'multi 2']);
    expect(new Set(sessions.map((s) => s.id)).size).toBe(2);
    const p = await h.api('PATCH', `/api/sessions/${sessions[0]!.id}`, { title: 'renamed' });
    expect(p.status).toBe(200);
    expect((await h.session(sessions[0]!.id))?.title).toBe('renamed');
    if (backend === 'tmux') {
      // the title must also reach the tmux session metadata (used when adopting without state.json)
      const { spawnSync } = await import('node:child_process');
      const out = spawnSync('tmux', ['-L', h.socket, 'show-options', '-t', `md-${sessions[0]!.id}`, '-v', '@md_title'], { encoding: 'utf8' });
      expect(out.stdout.trim()).toBe('renamed');
    }
    for (const s of sessions) await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 30000);

  it('rejects bad create requests', async () => {
    expect((await h.api('POST', '/api/sessions', { profileId: 'nope', cwd: h.work })).status).toBe(404);
    expect((await h.api('POST', '/api/sessions', { profileId, cwd: h.work + '/does-not-exist' })).status).toBe(400);
    expect((await h.api('POST', '/api/sessions', { profileId })).status).toBe(400);
  });

  it('a failing command yields an ended/error session, not a crash', async () => {
    const pr = await h.api('POST', '/api/profiles', { name: 'Broken', command: '/definitely/not/a/binary-xyz', tool: 'custom' });
    const r = await h.api('POST', '/api/sessions', { profileId: pr.body.id, cwd: h.work });
    expect(r.status).toBe(201);
    const id = (r.body as Session[])[0]!.id;
    const final = await waitFor(async () => {
      const s = await h.session(id);
      return s && (s.status === 'error' || s.status === 'ended') ? s : undefined;
    }, 8000, 'broken session to fail');
    expect(['error', 'ended']).toContain(final.status);
    // server is still healthy
    expect((await h.api('GET', '/api/state')).status).toBe(200);
  }, 20000);

  it('paste with and without submit; multi-line paste', async () => {
    const s = await h.createSession(profileId);
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo PASTE_A', submit: false });
    // not submitted yet: marker must not appear as command output (the echoed command line is allowed)
    await new Promise((r) => setTimeout(r, 500));
    expect((await logLines(s.id)).filter((l) => l.trim() === 'PASTE_A')).toHaveLength(0);
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: '', submit: true });
    await waitFor(async () => (await logLines(s.id)).some((l) => l.trim() === 'PASTE_A'), 8000, 'PASTE_A output');
    // arithmetic so the output differs from the typed text: without bracketed paste (bash 3.2 on macOS) the
    // tty echo of the second line can land on the same log line as the first line's output
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo ML_$((0+1))\necho ML_$((0+2))' });
    await waitFor(async () => {
      const l = await logLines(s.id);
      return l.some((x) => x.includes('ML_1')) && l.some((x) => x.includes('ML_2'));
    }, 8000, 'multi-line output');
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 30000);

  it('broadcast reaches several sessions and reports failures', async () => {
    const a = await h.createSession(profileId);
    const b = await h.createSession(profileId);
    const r = await h.api('POST', '/api/broadcast', { sessionIds: [a.id, b.id, 'ghost'], text: 'echo BCAST_OK' });
    expect(r.status).toBe(200);
    expect([...r.body.sent].sort()).toEqual([a.id, b.id].sort());
    expect(r.body.failed).toEqual(['ghost']);
    for (const id of [a.id, b.id]) await waitFor(async () => (await logLines(id)).some((l) => l.trim() === 'BCAST_OK'), 8000, `broadcast in ${id}`);
    for (const id of [a.id, b.id]) await h.api('DELETE', `/api/sessions/${id}?forget=1`);
  }, 30000);

  it('process exit marks the session ended with exit info', async () => {
    const s = await h.createSession(profileId);
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'exit 3' });
    const ended = await waitFor(async () => {
      const x = await h.session(s.id);
      return x?.status === 'ended' ? x : undefined;
    }, 10000, 'session exit');
    expect(ended.exitCode).toBe(3);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);

  // a Claude-like profile: a program that prints the arguments it was started with and stays up
  const resumable = async (script = 'echo "ARGS:$*"; exec sleep 60'): Promise<string> => {
    const r = await h.api('POST', '/api/profiles', { name: `Resumable ${Math.random()}`, command: 'bash', args: ['-c', script, 'prog'], tool: 'claude' });
    return r.body.id as string;
  };
  const ended = (id: string) => waitFor(async () => {
    const x = await h.session(id);
    return x?.status === 'ended' ? x : undefined;
  }, 10000, `${id} to end`);
  const rowsOf = async (conv: string) => ((await h.get('/api/state')).sessions as Session[]).filter((x) => x.toolSessionId === conv);

  it('Resume restarts an ended session in the same row; ended copies of the conversation go', async () => {
    const pid = await resumable();
    const a = await h.createSession(pid, { resumeToolSessionId: 'conv-r' });
    await h.api('DELETE', `/api/sessions/${a.id}`);
    await ended(a.id);
    // starting the conversation again from the dashboard replaces its ended row
    const b = await h.createSession(pid, { resumeToolSessionId: 'conv-r' });
    expect((await rowsOf('conv-r')).map((x) => x.id)).toEqual([b.id]);
    await waitFor(() => logHas(b.id, 'ARGS:--resume conv-r'), 8000, 'first run');
    await h.api('DELETE', `/api/sessions/${b.id}`);
    await ended(b.id);
    expect((await h.api('POST', `/api/sessions/${b.id}/resume`)).status).toBe(200);
    const live = await h.session(b.id);
    expect(live?.status).not.toBe('ended');
    expect(live?.statusReason).toBeUndefined();
    expect((await rowsOf('conv-r')).map((x) => x.id)).toEqual([b.id]);
    // the resumed program runs with the conversation id, and its output reaches the same row's log
    await waitFor(async () => (await logLines(b.id)).filter((l) => l.includes('ARGS:--resume conv-r')).length === 2, 8000, 'resumed run');
    expect((await h.api('POST', `/api/sessions/${b.id}/resume`)).status).toBe(409); // still running
    await h.api('DELETE', `/api/sessions/${b.id}?forget=1`);
  }, 40000);

  it('a conversation running again (e.g. resumed in a terminal) removes its ended rows', async () => {
    const pid = await resumable();
    const a = await h.createSession(pid, { resumeToolSessionId: 'conv-h' });
    await h.api('DELETE', `/api/sessions/${a.id}`);
    await ended(a.id);
    const other = await h.createSession(profileId);
    await h.api('POST', '/api/hook', { sessionId: other.id, event: 'SessionStart', payload: { session_id: 'conv-h', transcript_path: '/tmp/x.jsonl' } }, { 'x-manydeck-hook': h.srv.hookSecret });
    await waitFor(async () => (await h.session(a.id)) === undefined, 8000, 'ended row removed');
    expect((await rowsOf('conv-h')).map((x) => x.id)).toEqual([other.id]);
    await h.api('DELETE', `/api/sessions/${other.id}?forget=1`);
  }, 30000);

  it.runIf(backend === 'tmux')('on start, ended rows of a conversation that is running are removed', async () => {
    const pid = await resumable();
    const live = await h.createSession(profileId);
    await h.api('POST', '/api/hook', { sessionId: live.id, event: 'SessionStart', payload: { session_id: 'conv-p', transcript_path: '/tmp/x.jsonl' } }, { 'x-manydeck-hook': h.srv.hookSecret });
    await waitFor(async () => (await h.session(live.id))?.toolSessionId === 'conv-p', 8000, 'hook');
    const old = await h.createSession(pid, { resumeToolSessionId: 'conv-p' }); // a second copy, as older versions made
    await h.api('DELETE', `/api/sessions/${old.id}`);
    await ended(old.id);
    expect((await rowsOf('conv-p')).length).toBe(2);
    await h.restart();
    await waitFor(async () => (await rowsOf('conv-p')).length === 1, 8000, 'cleanup on start');
    expect((await rowsOf('conv-p')).map((x) => x.id)).toEqual([live.id]);
    await h.api('DELETE', `/api/sessions/${live.id}?forget=1`);
  }, 30000);

  it('a program that fails at once leaves its message, in the log and as the reason', async () => {
    const pid = await resumable('echo "No conversation found with session ID: $2" >&2; exit 1');
    const s = await h.createSession(pid, { resumeToolSessionId: 'gone-1' });
    const x = await ended(s.id);
    expect(x.exitCode).toBe(1);
    expect(await logHas(s.id, 'No conversation found with session ID: gone-1')).toBe(true);
    if (backend === 'tmux') expect(x.statusReason).toBe('Exited (1): No conversation found with session ID: gone-1');
    // resuming it again does not add a row
    await h.api('POST', `/api/sessions/${s.id}/resume`);
    await ended(s.id);
    expect((await rowsOf('gone-1')).map((y) => y.id)).toEqual([s.id]);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 30000);

  it('shows the git branch of the session folder and follows a switch made inside the session', async () => {
    const repo = join(h.tmpRoot, `repo-${backend}`);
    mkdirSync(join(repo, 'sub'), { recursive: true });
    const git = (...args: string[]): void => void execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
    const c = await connectWs(h);
    const s = await h.createSession(profileId, { cwd: join(repo, 'sub') });
    await waitFor(async () => (await h.session(s.id))?.branch === 'main', 4000, 'branch main');

    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'git switch -q -c feature/x' });
    await waitFor(async () => (await h.session(s.id))?.branch === 'feature/x', 6000, 'branch after switch');
    await c.waitFor((m): m is Extract<typeof m, { t: 'session' }> => m.t === 'session' && m.session.id === s.id && m.session.branch === 'feature/x');
    c.close();

    const plain = await h.createSession(profileId);
    await sleep(1500);
    expect((await h.session(plain.id))?.branch).toBeUndefined();
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    await h.api('DELETE', `/api/sessions/${plain.id}?forget=1`);
  }, 20000);

  it('log search finds output across sessions', async () => {
    const s = await h.createSession(profileId);
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo UNIQUE_NEEDLE_77' });
    await waitFor(async () => (await h.get('/api/search?q=unique_needle_77')).some((x: { sessionId: string }) => x.sessionId === s.id), 8000, 'search hit');
    const hits = await h.get('/api/search?q=UNIQUE_NEEDLE_77');
    expect(hits[0].sessionId).toBe(s.id);
    expect(typeof hits[0].line).toBe('number');
    expect(hits[0].text).toContain('UNIQUE_NEEDLE_77');
    expect(await h.get('/api/search?q=')).toEqual([]);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);

  it('an attached terminal gets every line of a burst of output, and the session size', async () => {
    const s = await h.createSession(profileId);
    const c = await connectWs(h);
    const watcher = await connectWs(h); // another terminal on the session, not on screen
    c.send({ t: 'attach', sessionId: s.id, cols: 100, rows: 20 });
    watcher.send({ t: 'attach', sessionId: s.id, cols: 0, rows: 0 });
    await c.waitFor((m) => m.t === 'replay' && m.sessionId === s.id);
    const r = await watcher.waitFor((m): m is Extract<typeof m, { t: 'replay' }> => m.t === 'replay' && m.sessionId === s.id);
    // tmux redraws its screen instead of scrolling when this much arrives at once: lines must not get lost
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'seq -f "row%g" 1 300' });
    await waitFor(() => c.outputFor(s.id).includes('row300'), 8000, 'burst output');
    const rows = new Set(c.outputFor(s.id).match(/row\d+/g));
    expect([...Array(300).keys()].filter((i) => !rows.has(`row${i + 1}`))).toEqual([]);
    if (backend === 'tmux') expect([r.cols, r.rows]).toEqual([100, 20]);
    c.send({ t: 'resize', sessionId: s.id, cols: 80, rows: 24 });
    if (backend === 'tmux') await watcher.waitFor((m) => m.t === 'size' && m.sessionId === s.id && m.cols === 80 && m.rows === 24);
    c.close();
    watcher.close();
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 30000);

  it('WS attach sends replay then live output; input and resize work', async () => {
    const s = await h.createSession(profileId);
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo BEFORE_ATTACH' });
    await waitFor(async () => logHas(s.id, 'BEFORE_ATTACH'), 8000, 'before attach');

    const c = await connectWs(h);
    const st = await c.waitFor((m): m is Extract<typeof m, { t: 'state' }> => m.t === 'state');
    expect(st.state.sessions.some((x: Session) => x.id === s.id)).toBe(true);

    c.send({ t: 'attach', sessionId: s.id, cols: 100, rows: 30 });
    const replay = await c.waitFor((m): m is Extract<typeof m, { t: 'replay' }> => m.t === 'replay' && m.sessionId === s.id);
    expect(replay.data).toContain('BEFORE_ATTACH');

    // re-typed until it shows: on Windows (ConPTY) keystrokes sent while the terminal is still repainting
    // after the attach resize are sometimes dropped
    let typed = 0;
    await waitFor(() => {
      if (Date.now() - typed > 1500) {
        typed = Date.now();
        c.send({ t: 'input', sessionId: s.id, data: 'echo LIVE_$((6*7))\r' });
      }
      return c.outputFor(s.id).includes('LIVE_42');
    }, 8000, 'live output').catch((e: Error) => {
      throw new Error(`${e.message}; terminal output was: ${JSON.stringify(c.outputFor(s.id).slice(-600))}`);
    });

    c.send({ t: 'resize', sessionId: s.id, cols: 90, rows: 25 });
    // resize is applied asynchronously (tmux resizes after SIGWINCH): re-ask until the new size shows up
    let last = 0;
    await waitFor(async () => {
      if (Date.now() - last > 400) {
        last = Date.now();
        await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'stty size' });
      }
      return c.outputFor(s.id).includes('25 90');
    }, 8000, 'stty size reflects resize');

    c.send({ t: 'detach', sessionId: s.id });
    c.close();
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 40000);

  it('two WS clients can attach to the same session; session updates are broadcast', async () => {
    const c1 = await connectWs(h);
    const c2 = await connectWs(h);
    const s = await h.createSession(profileId);
    for (const c of [c1, c2]) {
      await c.waitForAny((m) => m.t === 'session' && m.session.id === s.id);
      c.send({ t: 'attach', sessionId: s.id, cols: 80, rows: 24 });
      await c.waitFor((m): m is Extract<typeof m, { t: 'replay' }> => m.t === 'replay' && m.sessionId === s.id);
    }
    await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'echo BOTH_SEE' });
    await waitFor(() => c1.outputFor(s.id).includes('BOTH_SEE') && c2.outputFor(s.id).includes('BOTH_SEE'), 8000, 'both clients output');
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    await c1.waitForAny((m) => m.t === 'session-removed' && m.id === s.id);
    c1.close();
    c2.close();
  }, 30000);

  it('hook events update tool session id and transcript path', async () => {
    const s = await h.createSession(profileId);
    const r = await h.api(
      'POST',
      '/api/hook',
      { sessionId: s.id, event: 'SessionStart', payload: { session_id: 'tool-123', transcript_path: '/tmp/nonexistent.jsonl' } },
      { 'x-manydeck-hook': h.srv.hookSecret, authorization: '' },
    );
    expect(r.status).toBe(200);
    expect(r.body.tracked).toBe(true);
    const x = await waitFor(async () => {
      const y = await h.session(s.id);
      return y?.toolSessionId === 'tool-123' ? y : undefined;
    });
    expect(x.transcriptPath).toBe('/tmp/nonexistent.jsonl');
    const untracked = await h.api('POST', '/api/hook', { sessionId: 'nope', event: 'Stop', payload: {} }, { 'x-manydeck-hook': h.srv.hookSecret });
    expect(untracked.body.tracked).toBe(false);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);
});

describe('pty backend: bracketed paste only when the program asked for it', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness('pty');
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('sends raw text to a program that did not enable DECSET 2004, wrapped text to one that did', async () => {
    const mk = async (name: string, script: string): Promise<Session> => {
      const r = await h.api('POST', '/api/profiles', { name, command: 'bash', args: ['--norc', '--noprofile', '-c', script], tool: 'custom' });
      return h.createSession(r.body.id);
    };
    // plain: `cat -v` shows control characters as ^[ so any stray marker would be visible
    const plain = await mk('Plain', 'cat -v');
    const bp = await mk('Bracketed', "printf '\\033[?2004h'; cat -v");
    await waitFor(async () => (await h.get(`/api/sessions/${bp.id}/log`)).lines !== undefined, 4000);
    await new Promise((r) => setTimeout(r, 400));
    await h.api('POST', `/api/sessions/${plain.id}/input`, { text: 'hello plain' });
    await h.api('POST', `/api/sessions/${bp.id}/input`, { text: 'hello wrapped' });
    const hasLine = async (id: string, re: RegExp): Promise<boolean> => (await h.get(`/api/sessions/${id}/log?tail=0`)).lines.some((l: string) => re.test(l));
    await waitFor(() => hasLine(plain.id, /^hello plain$/), 6000, 'plain echo');
    await waitFor(() => hasLine(bp.id, /^\^\[\[200~hello wrapped\^\[\[201~$/), 6000, 'wrapped echo');
  }, 30000);
});

describe('external (watch-only) sessions', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness('pty');
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('a hook from a session manydeck did not start creates a watch-only session that follows hook status', async () => {
    const payload = { session_id: 'ext-tool-1', transcript_path: `${h.home}/.claude/projects/p/ext-tool-1.jsonl`, cwd: h.work };
    const hook = (event: string, extra: Record<string, unknown> = {}) =>
      h.api('POST', '/api/hook', { event, payload: { ...payload, ...extra } }, { 'x-manydeck-hook': h.srv.hookSecret, authorization: '' });
    const external = async (): Promise<Session[]> => ((await h.get('/api/state')).sessions as Session[]).filter((s) => s.origin === 'external');
    const status = (want: Session['status']) =>
      waitFor(async () => (await external()).find((s) => s.status === want), 5000, `external session ${want}`);

    expect((await hook('UserPromptSubmit')).body.tracked).toBe(true);
    const s = await status('working');
    expect(s).toMatchObject({ backend: 'none', cwd: h.work, toolSessionId: 'ext-tool-1', transcriptPath: payload.transcript_path });

    // no terminal to type into
    expect((await h.api('POST', `/api/sessions/${s.id}/input`, { text: 'hi' })).status).toBe(409);

    await hook('Stop');
    await status('idle');
    await hook('SessionEnd', { reason: 'prompt_input_exit' });
    await status('ended');

    // new activity from the same Claude session revives the same entry instead of adding one
    await hook('UserPromptSubmit');
    expect((await status('working')).id).toBe(s.id);
    expect(await external()).toHaveLength(1);
  }, 20000);

  it('a dismissed hook-only session ignores its hooks until it ends', async () => {
    const payload = { session_id: 'ext-dis', transcript_path: `${h.home}/.claude/projects/p/ext-dis.jsonl`, cwd: h.work };
    const hook = (event: string) => h.api('POST', '/api/hook', { event, payload }, { 'x-manydeck-hook': h.srv.hookSecret, authorization: '' });
    const find = async (): Promise<Session[]> => ((await h.get('/api/state')).sessions as Session[]).filter((x) => x.toolSessionId === 'ext-dis');
    await hook('UserPromptSubmit');
    const s = await waitFor(async () => (await find())[0], 5000, 'listed');
    await h.api('DELETE', `/api/sessions/${s.id}`);
    expect(await find()).toEqual([]);
    expect((await hook('Stop')).body.tracked).toBe(false);
    expect((await hook('UserPromptSubmit')).body.tracked).toBe(false);
    expect(await find()).toEqual([]);
    await hook('SessionEnd');
    // the next run shows again
    expect((await hook('UserPromptSubmit')).body.tracked).toBe(true);
    expect(await find()).toHaveLength(1);
  }, 20000);
});

describe('external sessions from the Claude Code process registry', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await makeHarness('pty', { pollMs: 200 });
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('lists a running session without any hook, and ends it when the registry drops it', async () => {
    const configDir = join(h.home, '.claude-reg');
    mkdirSync(join(configDir, 'sessions'), { recursive: true });
    const prof = await h.api('POST', '/api/profiles', { name: 'Reg', command: 'claude', tool: 'claude', configDir });
    expect(prof.status).toBe(201);
    const file = join(configDir, 'sessions', `${process.pid}.json`);
    writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: 'reg-1', cwd: h.work, kind: 'interactive', name: 'my-name', status: 'idle' }));
    // a file whose process is gone must be ignored
    writeFileSync(join(configDir, 'sessions', '999999.json'), JSON.stringify({ pid: 999999, sessionId: 'dead-1', cwd: h.work, kind: 'interactive' }));
    // a `claude -p` / SDK run (here: this very process again, so it is alive) is a script, not a session to list
    writeFileSync(join(configDir, 'sessions', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: 'sdk-1', cwd: h.work, kind: 'interactive', entrypoint: 'sdk-cli' }));

    const find = async (): Promise<Session[]> => ((await h.get('/api/state')).sessions as Session[]).filter((s) => s.origin === 'external');
    const s = await waitFor(async () => (await find())[0], 5000, 'registry session listed');
    expect(s).toMatchObject({ profileId: prof.body.id, title: 'my-name', status: 'idle', toolSessionId: 'reg-1', cwd: h.work });
    expect(s.transcriptPath).toContain(join(configDir, 'projects'));
    expect(await find()).toHaveLength(1);

    rmSync(file);
    await waitFor(async () => (await find()).find((x) => x.id === s.id && x.status === 'ended'), 5000, 'registry session ended');
  }, 20000);

  it('Dismiss removes a running session for good while that run lasts, across restarts; a later run shows again', async () => {
    const configDir = join(h.home, '.claude-dis');
    mkdirSync(join(configDir, 'sessions'), { recursive: true });
    await h.api('POST', '/api/profiles', { name: 'Dis', command: 'claude', tool: 'claude', configDir });
    const file = join(configDir, 'sessions', `${process.pid}.json`);
    const run = () => writeFileSync(file, JSON.stringify({ pid: process.pid, sessionId: 'dis-1', cwd: h.work, kind: 'interactive', status: 'busy' }));
    const find = async (): Promise<Session[]> => ((await h.get('/api/state')).sessions as Session[]).filter((x) => x.toolSessionId === 'dis-1');
    const hook = (event: string) => h.api('POST', '/api/hook', { event, payload: { session_id: 'dis-1', transcript_path: `${configDir}/projects/p/dis-1.jsonl`, cwd: h.work } }, { 'x-manydeck-hook': h.srv.hookSecret, authorization: '' });
    run();
    const s = await waitFor(async () => (await find())[0], 5000, 'listed');
    expect((await h.api('DELETE', `/api/sessions/${s.id}`)).status).toBe(200);
    // still running: neither the scan nor its hooks bring it back
    await hook('UserPromptSubmit');
    await new Promise((r) => setTimeout(r, 1000));
    expect(await find()).toEqual([]);
    await h.restart({ pollMs: 200 });
    await hook('Stop');
    await new Promise((r) => setTimeout(r, 1000));
    expect(await find()).toEqual([]);
    // that run ends, and a new run of the conversation is listed again
    rmSync(file);
    await new Promise((r) => setTimeout(r, 800));
    run();
    await waitFor(async () => (await find())[0], 5000, 'listed again');
    rmSync(file);
  }, 30000);
});

describe('pasted images and transcript details', () => {
  let h: Harness;
  let profileId: string;
  beforeAll(async () => {
    h = await makeHarness('pty');
    profileId = await h.createBashProfile();
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('saves a pasted image as a file under the session and removes it with the session record', async () => {
    const s = await h.createSession(profileId);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const up = await fetch(`${h.base}/api/sessions/${s.id}/image`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.srv.token}`, 'content-type': 'image/png' },
      body: png,
    });
    expect(up.status).toBe(200);
    const { path: file } = (await up.json()) as { path: string };
    expect(file.startsWith(join(h.mdHome, 'uploads', s.id))).toBe(true);
    expect(readFileSync(file)).toEqual(png);
    const bad = await fetch(`${h.base}/api/sessions/${s.id}/image`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.srv.token}`, 'content-type': 'text/plain' },
      body: 'x',
    });
    expect(bad.status).toBe(400);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    expect(existsSync(file)).toBe(false);
  }, 20000);

  it('saves a dropped file of any type under its own name and removes it with the session record', async () => {
    const s = await h.createSession(profileId);
    const body = Buffer.from('%PDF-1.4 fake');
    const up = await fetch(`${h.base}/api/sessions/${s.id}/file?name=${encodeURIComponent('../My Report (v2).pdf')}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${h.srv.token}`, 'content-type': 'application/pdf' },
      body,
    });
    expect(up.status).toBe(200);
    const { path: file } = (await up.json()) as { path: string };
    expect(file.startsWith(join(h.mdHome, 'uploads', s.id))).toBe(true);
    expect(basename(file)).toBe('My Report (v2).pdf');
    expect(readFileSync(file)).toEqual(body);
    // no content type and an empty name still work
    const plain = await fetch(`${h.base}/api/sessions/${s.id}/file`, { method: 'POST', headers: { authorization: `Bearer ${h.srv.token}` }, body: 'hi' });
    expect(basename(((await plain.json()) as { path: string }).path)).toBe('file');
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    expect(existsSync(file)).toBe(false);
  }, 20000);

  it('saves a dropped folder file by file, keeping its structure, and never writes outside the drop', async () => {
    const s = await h.createSession(profileId);
    const up = (q: string, body = 'x') =>
      fetch(`${h.base}/api/sessions/${s.id}/file?${q}`, { method: 'POST', headers: { authorization: `Bearer ${h.srv.token}` }, body });
    const drop = '1797000000000-ab12cd';
    const a = await up(`drop=${drop}&rel=${encodeURIComponent('my app/src/main.ts')}`, 'main');
    const b = await up(`drop=${drop}&rel=${encodeURIComponent('my app/README.md')}`, 'readme');
    expect([a.status, b.status]).toEqual([200, 200]);
    const ra = (await a.json()) as { path: string; root: string };
    const root = join(h.mdHome, 'uploads', s.id, drop, 'my app');
    expect(ra.root).toBe(root);
    expect(((await b.json()) as { root: string }).root).toBe(root);
    expect(readFileSync(join(root, 'src', 'main.ts'), 'utf8')).toBe('main');
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe('readme');
    // ".." and absolute parts are dropped, so nothing lands outside the drop folder
    const esc = await up(`drop=${drop}&rel=${encodeURIComponent('../../../../evil/x.txt')}`);
    expect(((await esc.json()) as { path: string }).path).toBe(join(h.mdHome, 'uploads', s.id, drop, 'evil', 'x.txt'));
    expect((await up(`drop=../x&rel=a/b`)).status).toBe(400);
    expect((await up(`drop=${drop}&rel=onlyfile.txt`)).status).toBe(400);
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
    expect(existsSync(root)).toBe(false);
  }, 20000);

  it('opens a file name relative to the session folder', async () => {
    const s = await h.createSession(profileId);
    mkdirSync(join(s.cwd, 'src'), { recursive: true });
    writeFileSync(join(s.cwd, 'src', 'app.ts'), 'export {}');
    const get = (q: string, method = 'GET') => fetch(`${h.base}/api/file?${q}`, { method, headers: { authorization: `Bearer ${h.srv.token}` } });
    const ok = await get(`path=src%2Fapp.ts&session=${s.id}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('export {}');
    expect((await get(`path=src&session=${s.id}`, 'HEAD')).status).toBe(200); // a folder
    expect((await get(`path=nope.ts&session=${s.id}`, 'HEAD')).status).toBe(404);
    expect((await get('path=src%2Fapp.ts', 'HEAD')).status).toBe(404); // no session: relative paths mean nothing
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);

  it('reports model, effort and context usage from the session transcript', async () => {
    const s = await h.createSession(profileId);
    const transcript = join(h.work, 't.jsonl');
    writeFileSync(
      transcript,
      JSON.stringify({
        type: 'assistant',
        effort: 'high',
        message: { model: 'claude-opus-5-5', usage: { input_tokens: 2, cache_read_input_tokens: 49_000, cache_creation_input_tokens: 998 } },
      }) + '\n',
    );
    await h.api('POST', '/api/hook', { sessionId: s.id, event: 'SessionStart', payload: { session_id: 't1', transcript_path: transcript } }, { 'x-manydeck-hook': h.srv.hookSecret, authorization: '' });
    const got = await waitFor(async () => {
      const x = await h.session(s.id);
      return x?.model ? x : undefined;
    }, 8000, 'transcript details');
    expect(got).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', contextTokens: 50_000, contextWindow: 200_000, contextWindowEstimated: true });
    await h.api('DELETE', `/api/sessions/${s.id}?forget=1`);
  }, 20000);
});
