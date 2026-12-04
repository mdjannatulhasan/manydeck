import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatMessage, HistoryEntry, ToolKind } from '../shared/types.js';

// ---------------------------------------------------------------------------
// transcript parsing (Claude Code JSONL)

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

/** One-line summary of a tool call's input. */
export function summarizeToolInput(name: string, input: unknown): string {
  if (!isObj(input)) return '';
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === 'string' && v.trim()) return v;
    }
    return undefined;
  };
  const direct = pick('command', 'file_path', 'path', 'notebook_path', 'pattern', 'url', 'query', 'description', 'prompt', 'skill', 'name');
  if (direct) return truncate(direct, 140);
  if (Array.isArray(input.todos)) return `${input.todos.length} todos`;
  try {
    return truncate(JSON.stringify(input), 140);
  } catch {
    return '';
  }
}

function toolText(name: string, input: unknown): string {
  const sum = summarizeToolInput(name, input);
  return sum ? `${name}: ${sum}` : name;
}

function parseTs(v: unknown): number | undefined {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return t;
  }
  return undefined;
}

function userTextToMessage(text: string): { role: ChatMessage['role']; text: string } | undefined {
  const t = text.trim();
  if (!t) return undefined;
  const stdout = /^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/.exec(t);
  if (stdout) {
    const inner = stdout[1]!.trim();
    return inner ? { role: 'system', text: inner } : undefined;
  }
  if (/^<local-command-stderr>/.test(t)) {
    return { role: 'system', text: t.replace(/<\/?local-command-stderr>/g, '').trim() };
  }
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(t);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim();
    return { role: 'user', text: args ? `${cmd[1]!.trim()} ${args}` : cmd[1]!.trim() };
  }
  if (/^<(system-reminder|command-message|bash-input|bash-stdout|bash-stderr|user-prompt-submit-hook)\b/.test(t) && !/^<bash-input>/.test(t)) return undefined;
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(t);
  if (bash) return { role: 'user', text: `! ${bash[1]!.trim()}` };
  if (/^\[Request interrupted by user/.test(t)) return { role: 'system', text: t };
  return { role: 'user', text: t };
}

/** Convert one JSONL entry into zero or more chat messages. Unknown shapes yield nothing. */
export function entryToMessages(entry: unknown, lineNo: number): ChatMessage[] {
  if (!isObj(entry)) return [];
  const type = entry.type;
  if (type !== 'user' && type !== 'assistant') return [];
  if (entry.isSidechain === true || entry.isMeta === true) return [];
  const msg = entry.message;
  if (!isObj(msg)) return [];
  const role = type === 'user' ? 'user' : 'assistant';
  const baseId = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : `L${lineNo}`;
  const ts = parseTs(entry.timestamp);
  const out: ChatMessage[] = [];
  let n = 0;
  const push = (r: ChatMessage['role'], text: string, toolName?: string) => {
    const m: ChatMessage = { id: n === 0 ? baseId : `${baseId}:${n}`, role: r, text };
    if (toolName) m.toolName = toolName;
    if (ts !== undefined) m.timestamp = ts;
    n++;
    out.push(m);
  };

  const content = msg.content;
  if (typeof content === 'string') {
    if (role === 'user') {
      const u = userTextToMessage(content);
      if (u) push(u.role, u.text);
    } else if (content.trim()) push('assistant', content.trim());
    return out;
  }
  if (!Array.isArray(content)) return out;

  let acc: string[] = [];
  const flush = () => {
    const text = acc.join('\n\n').trim();
    acc = [];
    if (!text) return;
    if (role === 'user') {
      const u = userTextToMessage(text);
      if (u) push(u.role, u.text);
    } else push('assistant', text);
  };

  for (const block of content) {
    if (typeof block === 'string') {
      acc.push(block);
      continue;
    }
    if (!isObj(block)) continue;
    switch (block.type) {
      case 'text':
        if (typeof block.text === 'string') acc.push(block.text);
        break;
      case 'image':
        acc.push('[image]');
        break;
      case 'tool_use': {
        flush();
        const name = typeof block.name === 'string' ? block.name : 'tool';
        push('tool', toolText(name, block.input), name);
        break;
      }
      case 'tool_result':
      case 'thinking':
      case 'redacted_thinking':
      default:
        break; // skipped by design
    }
  }
  flush();
  return out;
}

interface CacheEntry {
  line: number;
  byte: number;
  mtimeMs: number;
}
const offsetCache = new Map<string, CacheEntry>();

function remember(file: string, e: CacheEntry): void {
  offsetCache.delete(file);
  offsetCache.set(file, e);
  if (offsetCache.size > 64) offsetCache.delete(offsetCache.keys().next().value as string);
}

/**
 * Read chat messages from lines >= afterLine (0-based line index). `nextLine` is the index of the first line not yet consumed:
 * a trailing partial (unterminated, unparseable) line is left for the next call. Malformed complete lines are skipped.
 */
export async function readClaudeTranscript(file: string, afterLine = 0): Promise<{ messages: ChatMessage[]; nextLine: number }> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(file, 'r');
    const st = await fh.stat();
    let startByte = 0;
    let startLine = 0;
    const c = offsetCache.get(file);
    if (afterLine > 0 && c && c.line === afterLine && c.byte <= st.size) {
      startByte = c.byte;
      startLine = c.line;
    }
    const len = st.size - startByte;
    const buf = Buffer.alloc(Math.max(0, len));
    if (len > 0) await fh.read(buf, 0, len, startByte);
    // work in bytes so cached offsets stay exact
    const messages: ChatMessage[] = [];
    let lineNo = startLine;
    let pos = 0;
    let consumedBytes = 0;
    let consumedLines = startLine;
    while (pos < buf.length) {
      const nl = buf.indexOf(0x0a, pos);
      const terminated = nl !== -1;
      const end = terminated ? nl : buf.length;
      const raw = buf.toString('utf8', pos, end).replace(/\r$/, '');
      let parsed: unknown;
      let ok = true;
      if (raw.trim() === '') {
        ok = terminated; // blank line: consume if terminated
        parsed = undefined;
      } else {
        try {
          parsed = JSON.parse(raw);
        } catch {
          ok = terminated; // partial last line stays unconsumed; malformed terminated lines are skipped
          parsed = undefined;
        }
      }
      if (!ok) break;
      if (lineNo >= afterLine && parsed !== undefined) messages.push(...entryToMessages(parsed, lineNo));
      lineNo++;
      pos = terminated ? nl + 1 : buf.length;
      consumedBytes = pos;
      consumedLines = lineNo;
    }
    remember(file, { line: consumedLines, byte: startByte + consumedBytes, mtimeMs: st.mtimeMs });
    return { messages, nextLine: Math.max(consumedLines, afterLine) };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { messages: [], nextLine: afterLine };
    throw e;
  } finally {
    await fh?.close();
  }
}

// ---------------------------------------------------------------------------
// history

const HEAD_BYTES = 96 * 1024;
const TAIL_BYTES = 48 * 1024;

async function readEdges(file: string, size: number): Promise<string> {
  const fh = await fs.open(file, 'r');
  try {
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      const b = Buffer.alloc(size);
      await fh.read(b, 0, size, 0);
      return b.toString('utf8');
    }
    const head = Buffer.alloc(HEAD_BYTES);
    await fh.read(head, 0, HEAD_BYTES, 0);
    const tail = Buffer.alloc(TAIL_BYTES);
    await fh.read(tail, 0, TAIL_BYTES, size - TAIL_BYTES);
    const headStr = head.toString('utf8');
    const tailStr = tail.toString('utf8');
    return headStr.slice(0, headStr.lastIndexOf('\n') + 1) + '\n' + tailStr.slice(tailStr.indexOf('\n') + 1);
  } finally {
    await fh.close();
  }
}

function decodeProjectDir(name: string): string {
  // "-home-user-proj" -> "/home/user/proj" (lossy: dashes in names are ambiguous)
  if (/^[A-Za-z]--/.test(name)) return name.replace(/^([A-Za-z])--/, '$1:\\').replace(/-/g, '\\');
  return name.replace(/-/g, '/');
}

function firstPrompt(entry: Json): string | undefined {
  if (entry.type !== 'user' || entry.isMeta === true || entry.isSidechain === true) return undefined;
  const msgs = entryToMessages(entry, 0);
  const m = msgs.find((x) => x.role === 'user');
  return m ? truncate(m.text, 160) : undefined;
}

export async function listClaudeHistory(configDir: string, limit = 50): Promise<HistoryEntry[]> {
  const projectsDir = path.join(configDir, 'projects');
  let projectNames: string[];
  try {
    projectNames = await fs.readdir(projectsDir);
  } catch {
    return [];
  }
  const files: Array<{ file: string; project: string; mtimeMs: number; size: number }> = [];
  for (const project of projectNames) {
    const dir = path.join(projectsDir, project);
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.jsonl') || n.startsWith('agent-')) continue;
      const file = path.join(dir, n);
      try {
        const st = await fs.stat(file);
        if (st.isFile() && st.size > 0) files.push({ file, project, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* vanished */
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const out: HistoryEntry[] = [];
  for (const f of files) {
    if (out.length >= limit) break;
    let text: string;
    try {
      text = await readEdges(f.file, f.size);
    } catch {
      continue;
    }
    let cwd: string | undefined;
    let summary: string | undefined;
    let custom: string | undefined;
    let ai: string | undefined;
    let prompt: string | undefined;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e: unknown;
      try {
        e = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObj(e)) continue;
      if (!cwd && typeof e.cwd === 'string' && e.cwd) cwd = e.cwd;
      if (e.type === 'summary' && typeof e.summary === 'string' && e.summary.trim()) summary = e.summary.trim();
      else if (e.type === 'custom-title' && typeof e.customTitle === 'string') custom = e.customTitle.trim();
      else if (e.type === 'ai-title' && typeof e.aiTitle === 'string') ai = e.aiTitle.trim();
      else if (!prompt) prompt = firstPrompt(e);
    }
    const title = custom || summary || ai || prompt;
    if (!title) continue;
    out.push({
      toolSessionId: path.basename(f.file, '.jsonl'),
      cwd: cwd ?? decodeProjectDir(f.project),
      summary: truncate(title, 160),
      updatedAt: Math.round(f.mtimeMs),
      transcriptPath: f.file,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// resume

/** CLI arguments that resume a tool's previous session. Empty when the tool has no known resume form. */
export function resumeArgs(tool: ToolKind, toolSessionId: string): string[] {
  switch (tool) {
    case 'claude':
      return ['--resume', toolSessionId];
    case 'codex':
      return ['resume', toolSessionId];
    case 'cursor-agent':
      return ['--resume', toolSessionId];
    case 'opencode':
      return ['--session', toolSessionId];
    default:
      return [];
  }
}

/** A Claude Code process that is running right now, from `<configDir>/sessions/<pid>.json`. */
export interface ClaudeLiveSession {
  pid: number;
  toolSessionId: string;
  cwd: string;
  name?: string;
  busy: boolean;
  transcriptPath: string;
}

/**
 * Interactive Claude Code processes currently running under a config dir. Claude Code keeps one small JSON file
 * per process there; the format is internal and undocumented (seen with 2.1.x), so anything unexpected is skipped.
 */
export async function listClaudeLiveSessions(configDir: string): Promise<ClaudeLiveSession[]> {
  const dir = path.join(configDir, 'sessions');
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: ClaudeLiveSession[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as Record<string, unknown>;
    } catch {
      continue; // being rewritten, or not JSON
    }
    const pid = d.pid;
    const sessionId = d.sessionId;
    const cwd = d.cwd;
    if (typeof pid !== 'number' || typeof sessionId !== 'string' || !sessionId || typeof cwd !== 'string') continue;
    if (d.kind !== undefined && d.kind !== 'interactive') continue;
    // `claude -p` and SDK runs register as interactive too, with entrypoint "sdk-cli": scripts, not sessions to watch
    if (typeof d.entrypoint === 'string' && d.entrypoint.startsWith('sdk')) continue;
    try {
      process.kill(pid, 0);
    } catch {
      continue; // stale file: the process is gone
    }
    out.push({
      pid,
      toolSessionId: sessionId,
      cwd,
      name: typeof d.name === 'string' && d.name ? d.name : undefined,
      busy: d.status === 'busy',
      transcriptPath: path.join(configDir, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`),
    });
  }
  return out;
}

// ---------- Codex ----------
// Codex CLI writes one "rollout" JSONL per session under <CODEX_HOME>/sessions/YYYY/MM/DD/. The format is internal
// (seen with codex-cli 0.173): `session_meta` first, then `response_item` lines (messages, tool calls) and
// `event_msg` lines (`task_started` / `task_complete` around each turn). Unknown lines are skipped.

export function isCodexRollout(file: string): boolean {
  return /^rollout-.*\.jsonl$/.test(path.basename(file));
}

/** Context that Codex injects as "user" messages (AGENTS.md, environment), not something the user typed. */
function codexInjected(text: string): boolean {
  return /^\s*(<[a-z_]+>|# AGENTS\.md instructions)/.test(text);
}

function codexText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
    .filter((t) => t && !codexInjected(t))
    .join('\n\n');
}

export async function readCodexTranscript(file: string, afterLine = 0): Promise<{ messages: ChatMessage[]; nextLine: number }> {
  const lines = (await fs.readFile(file, 'utf8')).split('\n');
  lines.pop(); // either the empty piece after the final newline, or a line that is still being written
  const messages: ChatMessage[] = [];
  for (let i = Math.max(0, afterLine); i < lines.length; i++) {
    let d: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
    try {
      d = JSON.parse(lines[i]!) as typeof d;
    } catch {
      continue;
    }
    const p = d.payload;
    if (d.type !== 'response_item' || !p) continue;
    const timestamp = d.timestamp ? Date.parse(d.timestamp) || undefined : undefined;
    const id = typeof p.id === 'string' ? p.id : `line-${i}`;
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const text = codexText(p.content);
      if (text) messages.push({ id, role: p.role, text, timestamp });
    } else if (p.type === 'custom_tool_call' || p.type === 'function_call') {
      const input = typeof p.input === 'string' ? p.input : typeof p.arguments === 'string' ? p.arguments : '';
      messages.push({ id, role: 'tool', toolName: typeof p.name === 'string' ? p.name : 'tool', text: '```\n' + input.slice(0, 4000) + '\n```', timestamp });
    }
  }
  return { messages, nextLine: lines.length };
}

/** Chat transcript of any supported tool, chosen by file name. */
export function readTranscript(file: string, afterLine = 0): Promise<{ messages: ChatMessage[]; nextLine: number }> {
  return isCodexRollout(file) ? readCodexTranscript(file, afterLine) : readClaudeTranscript(file, afterLine);
}

async function firstLine(file: string): Promise<string> {
  const fh = await fs.open(file, 'r');
  try {
    let text = '';
    const buf = Buffer.alloc(64 * 1024);
    for (let pos = 0; pos < 4 * 1024 * 1024; ) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      text += buf.toString('utf8', 0, bytesRead);
      const nl = text.indexOf('\n');
      if (nl >= 0) return text.slice(0, nl);
      pos += bytesRead;
    }
    return text;
  } finally {
    await fh.close();
  }
}

/**
 * The most recently written Codex rollout that was started in `cwd` (looking back `days` days) and is not in
 * `exclude`. Used to pair a running codex process with its transcript: Codex keeps no pid-to-session record.
 */
export async function findCodexRollout(
  codexHome: string,
  cwd: string,
  exclude: Set<string> = new Set(),
  days = 14,
  now = Date.now(),
): Promise<{ file: string; toolSessionId: string } | undefined> {
  const found: { file: string; mtime: number }[] = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(now - i * 86400000);
    for (const day of new Set([
      // the folder is named after local or UTC time depending on the Codex version: look in both
      [d.getFullYear(), d.getMonth() + 1, d.getDate()],
      [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()],
    ].map(([y, m, dd]) => path.join(String(y), String(m).padStart(2, '0'), String(dd).padStart(2, '0'))))) {
      const dir = path.join(codexHome, 'sessions', day);
      for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
        const file = path.join(dir, name);
        if (!isCodexRollout(name) || exclude.has(file)) continue;
        const st = await fs.stat(file).catch(() => undefined);
        if (st) found.push({ file, mtime: st.mtimeMs });
      }
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  for (const f of found.slice(0, 40)) {
    try {
      const meta = (JSON.parse(await firstLine(f.file)) as { payload?: { cwd?: unknown; id?: unknown } }).payload;
      if (meta && meta.cwd === cwd && typeof meta.id === 'string') return { file: f.file, toolSessionId: meta.id };
    } catch {
      /* not a rollout we understand */
    }
  }
  return undefined;
}

/** True while a Codex turn is running: the last turn marker near the end of the rollout is `task_started`. */
export async function codexRolloutBusy(file: string): Promise<boolean> {
  const fh = await fs.open(file, 'r');
  try {
    const { size, mtimeMs } = await fh.stat();
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const tail = buf.toString('utf8');
    const started = tail.lastIndexOf('"type":"task_started"');
    const done = tail.lastIndexOf('"type":"task_complete"');
    if (started < 0 && done < 0) return Date.now() - mtimeMs < 10000; // a long turn: judge by recent writes
    return started > done;
  } finally {
    await fh.close();
  }
}

// ---------- model / effort / context usage ----------

export interface TranscriptMeta {
  model?: string;
  effort?: string;
  /** tokens in the context window as of the last model call */
  contextTokens?: number;
  /** the window size when the tool records it (Codex); undefined for Claude Code, which does not */
  contextWindow?: number;
}

/** Last ~512 KB of a file as complete lines, newest last. */
async function tailLines(file: string, bytes = 512 * 1024): Promise<string[]> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    if (len < size) lines.shift(); // first piece is a partial line
    return lines;
  } finally {
    await fh.close();
  }
}

/**
 * Model, effort and context usage from the newest entries of a Claude Code or Codex transcript.
 * Both formats are internal to those tools (Claude Code 2.1.x, codex-cli 0.173); missing fields stay undefined.
 */
export async function readTranscriptMeta(file: string): Promise<TranscriptMeta> {
  const lines = await tailLines(file);
  const meta: TranscriptMeta = {};
  const codex = isCodexRollout(file);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let d: Record<string, unknown>;
    try {
      d = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (codex) {
      const p = (d.payload ?? {}) as Record<string, unknown>;
      if (d.type === 'turn_context') {
        if (typeof p.model === 'string') meta.model ??= p.model;
        if (typeof p.effort === 'string') meta.effort ??= p.effort;
      } else if (d.type === 'event_msg' && p.type === 'token_count' && meta.contextTokens === undefined) {
        const info = (p.info ?? {}) as { last_token_usage?: { input_tokens?: unknown }; model_context_window?: unknown };
        if (typeof info.last_token_usage?.input_tokens === 'number') meta.contextTokens = info.last_token_usage.input_tokens;
        if (typeof info.model_context_window === 'number') meta.contextWindow = info.model_context_window;
      }
      if (meta.model && meta.effort && meta.contextTokens !== undefined) break;
    } else {
      if (d.type !== 'assistant' || d.isSidechain === true) continue;
      const m = (d.message ?? {}) as { model?: unknown; usage?: Record<string, unknown> };
      if (typeof m.model !== 'string' || m.model.startsWith('<')) continue; // "<synthetic>" placeholder entries
      meta.model = m.model;
      if (typeof d.effort === 'string') meta.effort = d.effort;
      const u = m.usage ?? {};
      const n = (k: string) => (typeof u[k] === 'number' ? (u[k] as number) : 0);
      meta.contextTokens = n('input_tokens') + n('cache_read_input_tokens') + n('cache_creation_input_tokens');
      break;
    }
  }
  return meta;
}
