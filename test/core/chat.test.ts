import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listClaudeHistory, readClaudeTranscript, resumeArgs } from '../../src/core/index.js';
import { rmrf, tmpDir, writeFile } from './helpers.js';

let dir: string;
beforeEach(async () => {
  dir = await tmpDir();
});
afterEach(async () => {
  await rmrf(dir);
});

const J = (o: unknown) => JSON.stringify(o);
const user = (text: unknown, extra: object = {}) => J({ type: 'user', uuid: 'u' + Math.random().toString(36).slice(2, 7), timestamp: '2026-01-02T03:04:05.000Z', cwd: '/proj', message: { role: 'user', content: text }, ...extra });
const asst = (content: unknown[], extra: object = {}) => J({ type: 'assistant', uuid: 'a' + Math.random().toString(36).slice(2, 7), timestamp: '2026-01-02T03:04:06.000Z', message: { role: 'assistant', content }, ...extra });

describe('readClaudeTranscript', () => {
  it('parses user/assistant text, tool_use as compact tool messages; skips thinking, tool_result, sidechain, meta, unknown', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(
      f,
      [
        J({ type: 'summary', summary: 'Old summary', leafUuid: 'x' }),
        J({ type: 'file-history-snapshot', messageId: 'm', snapshot: {} }),
        user('Fix the bug in parser.ts', { uuid: 'U1' }),
        asst([{ type: 'thinking', thinking: 'secret thoughts', signature: 'sig' }], { uuid: 'A0' }),
        asst([{ type: 'text', text: 'Sure, looking.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/proj/parser.ts' } }, { type: 'text', text: 'Done reading.' }], { uuid: 'A1' }),
        user([{ type: 'tool_result', tool_use_id: 't1', content: 'file contents' }]),
        asst([{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test\n  --silent', description: 'run tests' } }], { uuid: 'A2' }),
        asst([{ type: 'tool_use', id: 't3', name: 'TodoWrite', input: { todos: [{}, {}, {}] } }], { uuid: 'A3' }),
        asst([{ type: 'tool_use', id: 't4', name: 'Weird', input: { a: { b: 1 } } }], { uuid: 'A4' }),
        user('sidechain prompt', { isSidechain: true }),
        asst([{ type: 'text', text: 'sidechain answer' }], { isSidechain: true }),
        user('Caveat: meta text', { isMeta: true }),
        user([{ type: 'text', text: 'second ' }, { type: 'text', text: 'part' }, { type: 'image', source: {} }], { uuid: 'U2' }),
        J({ type: 'system', content: 'hook ran' }),
        J({ type: 'assistant', message: 'not an object content' }),
        J({ type: 'assistant', message: { content: 42 } }),
        J({ type: 'user' }),
        J([1, 2, 3]),
        J(null),
      ].join('\n') + '\n',
    );
    const r = await readClaudeTranscript(f);
    expect(r.nextLine).toBe(19);
    expect(r.messages.map((m) => [m.role, m.text, m.toolName])).toEqual([
      ['user', 'Fix the bug in parser.ts', undefined],
      ['assistant', 'Sure, looking.', undefined],
      ['tool', 'Read: /proj/parser.ts', 'Read'],
      ['assistant', 'Done reading.', undefined],
      ['tool', 'Bash: npm test --silent', 'Bash'],
      ['tool', 'TodoWrite: 3 todos', 'TodoWrite'],
      ['tool', 'Weird: {"a":{"b":1}}', 'Weird'],
      ['user', 'second \n\npart\n\n[image]', undefined],
    ]);
    expect(r.messages[0]!.id).toBe('U1');
    expect(r.messages[1]!.id).toBe('A1');
    expect(r.messages[2]!.id).toBe('A1:1');
    expect(new Set(r.messages.map((m) => m.id)).size).toBe(r.messages.length);
    expect(r.messages[0]!.timestamp).toBe(Date.parse('2026-01-02T03:04:05.000Z'));
  });

  it('handles string assistant content and slash-command wrappers', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(
      f,
      [
        asst('plain string reply'),
        user('<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep it short</command-args>'),
        user('<local-command-stdout>Compacted</local-command-stdout>'),
        user('<local-command-stdout></local-command-stdout>'),
        user('<system-reminder>ignore me</system-reminder>'),
        user('[Request interrupted by user]'),
      ].join('\n') + '\n',
    );
    const r = await readClaudeTranscript(f);
    expect(r.messages.map((m) => [m.role, m.text])).toEqual([
      ['assistant', 'plain string reply'],
      ['user', '/compact keep it short'],
      ['system', 'Compacted'],
      ['system', '[Request interrupted by user]'],
    ]);
  });

  it('skips malformed complete lines but consumes them', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(f, [user('one'), '{broken json', '', user('two')].join('\n') + '\n');
    const r = await readClaudeTranscript(f);
    expect(r.messages.map((m) => m.text)).toEqual(['one', 'two']);
    expect(r.nextLine).toBe(4);
  });

  it('leaves a partial last line unconsumed and picks it up once complete (incremental)', async () => {
    const f = path.join(dir, 't.jsonl');
    const second = user('second');
    await writeFile(f, user('first') + '\n' + second.slice(0, 20));
    let r = await readClaudeTranscript(f);
    expect(r.messages.map((m) => m.text)).toEqual(['first']);
    expect(r.nextLine).toBe(1);
    // still partial
    r = await readClaudeTranscript(f, r.nextLine);
    expect(r.messages).toEqual([]);
    expect(r.nextLine).toBe(1);
    await fs.appendFile(f, second.slice(20) + '\n' + asst([{ type: 'text', text: 'third' }]) + '\n');
    r = await readClaudeTranscript(f, 1);
    expect(r.messages.map((m) => m.text)).toEqual(['second', 'third']);
    expect(r.nextLine).toBe(3);
    // nothing new
    r = await readClaudeTranscript(f, 3);
    expect(r).toEqual({ messages: [], nextLine: 3 });
  });

  it('accepts a complete last line without trailing newline', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(f, user('a') + '\n' + user('b'));
    const r = await readClaudeTranscript(f);
    expect(r.messages.map((m) => m.text)).toEqual(['a', 'b']);
    expect(r.nextLine).toBe(2);
  });

  it('afterLine without cached offset (fresh process) still works, CRLF tolerated', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(f, [user('l0'), user('l1'), user('l2')].join('\r\n') + '\r\n');
    const r = await readClaudeTranscript(f, 2);
    expect(r.messages.map((m) => m.text)).toEqual(['l2']);
    expect(r.nextLine).toBe(3);
  });

  it('missing file returns empty', async () => {
    expect(await readClaudeTranscript(path.join(dir, 'nope.jsonl'), 5)).toEqual({ messages: [], nextLine: 5 });
  });

  it('handles multi-byte characters across incremental reads (byte offsets)', async () => {
    const f = path.join(dir, 't.jsonl');
    await writeFile(f, user('héllo wörld ✓ 日本語') + '\n');
    let r = await readClaudeTranscript(f);
    await fs.appendFile(f, user('second ✓') + '\n');
    r = await readClaudeTranscript(f, r.nextLine);
    expect(r.messages.map((m) => m.text)).toEqual(['second ✓']);
  });

  it('is fast enough on large transcripts when polled incrementally', async () => {
    const f = path.join(dir, 'big.jsonl');
    const lines: string[] = [];
    for (let i = 0; i < 20000; i++) lines.push(user('message ' + i + ' ' + 'x'.repeat(200)));
    await writeFile(f, lines.join('\n') + '\n');
    let r = await readClaudeTranscript(f);
    expect(r.messages).toHaveLength(20000);
    await fs.appendFile(f, user('tail') + '\n');
    const t0 = Date.now();
    r = await readClaudeTranscript(f, r.nextLine);
    expect(r.messages.map((m) => m.text)).toEqual(['tail']);
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('listClaudeHistory', () => {
  async function seed() {
    const cfg = path.join(dir, '.claude-x');
    const p1 = path.join(cfg, 'projects', '-home-u-proj-a');
    const p2 = path.join(cfg, 'projects', '-home-u-proj-b');
    await writeFile(path.join(p1, 's1.jsonl'), [user('First prompt of session one', { cwd: '/home/u/proj-a' }), asst([{ type: 'text', text: 'ok' }])].join('\n') + '\n');
    await writeFile(path.join(p1, 's2.jsonl'), [J({ type: 'summary', summary: 'Refactor the router', leafUuid: 'z' }), user('hello', { cwd: '/home/u/proj-a' })].join('\n') + '\n');
    await writeFile(path.join(p2, 's3.jsonl'), [J({ type: 'file-history-snapshot' }), user('<system-reminder>x</system-reminder>', { cwd: undefined }), user('Real question here\nwith second line', { cwd: undefined })].join('\n') + '\n');
    await writeFile(path.join(p2, 'agent-abc.jsonl'), user('sidechain agent file') + '\n');
    await writeFile(path.join(p2, 'empty.jsonl'), '');
    await writeFile(path.join(p2, 'junk.jsonl'), 'not json at all\n');
    await writeFile(path.join(p2, 'notes.txt'), 'x');
    const now = Date.now() / 1000;
    await fs.utimes(path.join(p1, 's1.jsonl'), now - 300, now - 300);
    await fs.utimes(path.join(p1, 's2.jsonl'), now - 100, now - 100);
    await fs.utimes(path.join(p2, 's3.jsonl'), now - 200, now - 200);
    return cfg;
  }

  it('lists sessions newest first with summary/cwd/transcriptPath', async () => {
    const cfg = await seed();
    const h = await listClaudeHistory(cfg);
    expect(h.map((e) => e.toolSessionId)).toEqual(['s2', 's3', 's1']);
    expect(h[0]).toMatchObject({ summary: 'Refactor the router', cwd: '/home/u/proj-a', transcriptPath: path.join(cfg, 'projects/-home-u-proj-a/s2.jsonl') });
    expect(h[1]!.summary).toBe('Real question here with second line');
    expect(h[1]!.cwd).toBe('/home/u/proj/b'); // decoded from dir name when entries carry no cwd (lossy)
    expect(h[2]!.summary).toBe('First prompt of session one');
    expect(h[2]!.cwd).toBe('/home/u/proj-a');
    expect(Math.abs(h[0]!.updatedAt - (Date.now() - 100_000))).toBeLessThan(5000);
  });

  it('respects limit and tolerates missing dir', async () => {
    const cfg = await seed();
    expect(await listClaudeHistory(cfg, 2)).toHaveLength(2);
    expect(await listClaudeHistory(path.join(dir, 'missing'))).toEqual([]);
  });

  it('reads titles from the tail of large files', async () => {
    const cfg = path.join(dir, 'c');
    const f = path.join(cfg, 'projects', '-x', 'big.jsonl');
    const lines = [user('start prompt', { cwd: '/x' })];
    for (let i = 0; i < 2500; i++) lines.push(asst([{ type: 'text', text: 'y'.repeat(100) }]));
    lines.push(J({ type: 'ai-title', aiTitle: 'AI made title' }));
    await writeFile(f, lines.join('\n') + '\n');
    const h = await listClaudeHistory(cfg);
    expect(h[0]!.summary).toBe('AI made title');
  });
});

describe('resumeArgs', () => {
  it('claude uses --resume', () => {
    expect(resumeArgs('claude', 'abc-123')).toEqual(['--resume', 'abc-123']);
  });
  it('other tools', () => {
    expect(resumeArgs('codex', 'x')).toEqual(['resume', 'x']);
    expect(resumeArgs('cursor-agent', 'x')).toEqual(['--resume', 'x']);
    expect(resumeArgs('opencode', 'x')).toEqual(['--session', 'x']);
    expect(resumeArgs('custom', 'x')).toEqual([]);
    expect(resumeArgs('aider', 'x')).toEqual([]);
  });
});

describe('Codex rollout transcripts', () => {
  const line = (type: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: '2026-12-02T09:34:50.000Z', type, payload }) + '\n';
  const msg = (role: string, text: string, id: string) =>
    line('response_item', { type: 'message', id, role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] });

  it('reads user and assistant messages and tool calls, skips injected context, and finds the rollout by cwd', async () => {
    const { mkdtemp, mkdir, writeFile, appendFile } = await import('node:fs/promises');
    const os = await import('node:os');
    const nodePath = await import('node:path');
    const { readTranscript, findCodexRollout, codexRolloutBusy } = await import('../../src/core/index.js');
    const codexHome = await mkdtemp(nodePath.join(os.tmpdir(), 'mdcodex-'));
    const now = Date.UTC(2026, 11, 2, 12);
    const dir = nodePath.join(codexHome, 'sessions', '2026', '12', '02');
    await mkdir(dir, { recursive: true });
    const file = nodePath.join(dir, 'rollout-2026-12-02T09-34-50-abc.jsonl');
    await writeFile(
      file,
      line('session_meta', { id: 'abc', cwd: '/work/proj' }) +
        line('event_msg', { type: 'task_started' }) +
        msg('developer', 'You are Codex', 'm0') +
        msg('user', '<environment_context>\n  <cwd>/work/proj</cwd>', 'm1') +
        msg('user', 'fix the bug', 'm2') +
        line('response_item', { type: 'custom_tool_call', id: 't1', name: 'exec', input: 'ls' }) +
        msg('assistant', 'Done.', 'm3'),
    );
    await writeFile(nodePath.join(dir, 'rollout-2026-12-02T08-00-00-other.jsonl'), line('session_meta', { id: 'other', cwd: '/elsewhere' }));

    expect(await findCodexRollout(codexHome, '/work/proj', new Set(), 14, now)).toEqual({ file, toolSessionId: 'abc' });
    expect(await findCodexRollout(codexHome, '/work/proj', new Set([file]), 14, now)).toBeUndefined();

    const r = await readTranscript(file);
    expect(r.messages.map((m) => [m.role, m.toolName ?? m.text])).toEqual([['user', 'fix the bug'], ['tool', 'exec'], ['assistant', 'Done.']]);
    expect(await codexRolloutBusy(file)).toBe(true);

    await appendFile(file, line('event_msg', { type: 'task_complete' }) + msg('user', 'thanks', 'm4'));
    expect(await codexRolloutBusy(file)).toBe(false);
    const more = await readTranscript(file, r.nextLine);
    expect(more.messages.map((m) => m.text)).toEqual(['thanks']);
  });
});
