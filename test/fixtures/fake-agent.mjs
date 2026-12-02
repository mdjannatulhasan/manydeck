#!/usr/bin/env node
// Fake interactive agent CLI for manydeck end-to-end tests.
//   work N   -> spinner output for N seconds, then "Done."
//   ask      -> Claude-style permission menu, waits for a key (1/y/Enter = yes, 2/n/Esc = no)
//   echo X   -> prints X
//   exit     -> exits
// With FAKE_AGENT_HOOKS=1 it also calls the hook script given in FAKE_AGENT_HOOK_CMD (path to hook.cjs, or a full command
// line) with SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / Notification / Stop / SessionEnd, JSON on stdin.
//
// Extra flags (all off by default, existing tests are unaffected):
//   FAKE_AGENT_SETTINGS_HOOKS=1  run the hook commands found in $CLAUDE_CONFIG_DIR/settings.json (like real Claude Code does,
//                                so hooks installed by manydeck are what actually fires). Implies hooks on.
//   FAKE_AGENT_JSONL=1           write a Claude-style JSONL transcript to $CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<uuid>.jsonl,
//                                and report its path as transcript_path in every hook payload (SessionStart included).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const settingsHooks = process.env.FAKE_AGENT_SETTINGS_HOOKS === '1';
const jsonl = process.env.FAKE_AGENT_JSONL === '1';
const hooksOn = process.env.FAKE_AGENT_HOOKS === '1' || settingsHooks;
const hookCmd = process.env.FAKE_AGENT_HOOK_CMD || '';
const sessionId = process.env.FAKE_AGENT_SESSION_ID || (jsonl ? randomUUID() : 'fake-session-1');
let transcript = process.env.FAKE_AGENT_TRANSCRIPT || '';
if (jsonl && !transcript) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '/tmp', '.claude'), 'projects', process.cwd().replace(/[/\\.]/g, '-'));
  mkdirSync(dir, { recursive: true });
  transcript = join(dir, `${sessionId}.jsonl`);
}

function record(type, content) {
  if (!jsonl) return;
  const entry = { type, uuid: randomUUID(), sessionId, cwd: process.cwd(), timestamp: new Date().toISOString(), message: { role: type, content } };
  appendFileSync(transcript, JSON.stringify(entry) + '\n');
}
const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const out = (s) => process.stdout.write(s);

function settingsCommands(event) {
  try {
    const file = join(process.env.CLAUDE_CONFIG_DIR || join(process.env.HOME || '/tmp', '.claude'), 'settings.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    const groups = (cfg.hooks && cfg.hooks[event]) || [];
    return groups.flatMap((g) => (g.hooks || []).filter((h) => h.type === 'command' && h.command).map((h) => h.command));
  } catch {
    return [];
  }
}

function hook(event, extra = {}) {
  if (settingsHooks) {
    const payload = JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: process.cwd(), hook_event_name: event, ...extra });
    for (const cmd of settingsCommands(event)) {
      spawnSync(cmd, { input: payload, env: process.env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000, shell: true });
    }
    return;
  }
  if (!hooksOn || !hookCmd) return;
  const payload = JSON.stringify({
    session_id: sessionId,
    transcript_path: transcript,
    cwd: process.cwd(),
    hook_event_name: event,
    ...extra,
  });
  const opts = { input: payload, env: process.env, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 };
  if (existsSync(hookCmd)) spawnSync(process.execPath, [hookCmd, event], opts);
  else spawnSync(`${hookCmd} ${event}`, { ...opts, shell: true });
}

let mode = 'line'; // 'line' | 'key' | 'busy'
let lineBuf = '';
const inbox = [];
let exiting = false;
let keyResolve;

function prompt() {
  out('\n> ');
}

function finish(code = 0) {
  if (exiting) return;
  exiting = true;
  if (process.stdout.isTTY) out('\x1b[?2004l');
  hook('SessionEnd', { reason: 'prompt_input_exit' });
  out('Bye.\n');
  if (process.stdin.isTTY) {
    try { process.stdin.setRawMode(false); } catch { /* ignore */ }
  }
  process.exit(code);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runWork(seconds) {
  hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: `sleep ${seconds}` } });
  const end = Date.now() + seconds * 1000;
  let i = 0;
  while (Date.now() < end) {
    const left = Math.max(0, Math.ceil((end - Date.now()) / 1000));
    out(`\r\x1b[2K${FRAMES[i++ % FRAMES.length]} Working... (${left}s \u00b7 esc to interrupt)`);
    await sleep(100);
  }
  out('\r\x1b[2K');
  hook('PostToolUse', { tool_name: 'Bash' });
  out('Done.\n');
}

function waitForKey() {
  return new Promise((resolve) => {
    keyResolve = resolve;
    mode = 'key';
    dispatch();
  });
}

async function runAsk() {
  hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
  hook('Notification', { message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' });
  out('\nBash command\n  rm -rf build\n\nDo you want to proceed?\n\u276f 1. Yes\n  2. No\n');
  const key = await waitForKey();
  const ok = key === '1' || key === 'y' || key === '\r' || key === '\n';
  out(ok ? '\nApproved.\n' : '\nDenied.\n');
  return ok;
}

async function handle(line) {
  const text = line.trim();
  if (text === 'exit' || text === 'quit') return finish(0);
  record('user', text);
  hook('UserPromptSubmit', { prompt: text });
  const [cmd, ...rest] = text.split(/\s+/);
  let reply = '';
  if (cmd === 'work') {
    const n = Number(rest[0] ?? '3');
    await runWork(Number.isFinite(n) && n >= 0 ? n : 3);
    reply = 'Done.';
  } else if (cmd === 'ask') {
    const ok = await runAsk();
    reply = ok ? 'Approved.' : 'Denied.';
  } else if (cmd === 'echo') {
    reply = rest.join(' ');
    out(reply + '\n');
  } else {
    reply = `Unknown command: ${text}`;
    out(`${reply}\n`);
  }
  record('assistant', [{ type: 'text', text: reply }]);
  hook('Stop');
}

// Bracketed paste (DECSET 2004), like real TUIs: the markers are swallowed, the pasted text is typed.
let inPaste = false;
let escBuf = '';
function filterPaste(chunk) {
  let out = '';
  for (const ch of chunk) {
    if (escBuf || ch === '\x1b') {
      escBuf += ch;
      if (escBuf === '\x1b[200~') { inPaste = true; escBuf = ''; continue; }
      if (escBuf === '\x1b[201~') { inPaste = false; escBuf = ''; continue; }
      if ('\x1b[200~'.startsWith(escBuf) || '\x1b[201~'.startsWith(escBuf)) continue;
      out += escBuf;
      escBuf = '';
      continue;
    }
    out += ch;
  }
  if (escBuf === '\x1b') { out += escBuf; escBuf = ''; } // a lone Esc key
  return out;
}

function onChar(ch) {
  if (ch === '\x03') return finish(130);
  if (mode === 'key') {
    if (['1', '2', 'y', 'n', 'Y', 'N', '\r', '\n', '\x1b'].includes(ch)) {
      const r = keyResolve;
      keyResolve = undefined;
      mode = 'busy';
      r?.(ch === '\x1b' ? 'n' : ch.toLowerCase());
    }
    return;
  }
  if (ch === '\r' || ch === '\n') {
    const line = lineBuf;
    lineBuf = '';
    if (process.stdin.isTTY) out('\r\n');
    if (line.trim() === '') return;
    mode = 'busy';
    handle(line).then(() => {
      if (exiting) return;
      mode = 'line';
      prompt();
      dispatch();
    });
    return;
  }
  if (ch === '\x7f' || ch === '\b') {
    if (lineBuf.length) {
      lineBuf = lineBuf.slice(0, -1);
      if (process.stdin.isTTY) out('\b \b');
    }
    return;
  }
  if (ch < ' ' && ch !== '\t') return;
  lineBuf += ch;
  if (process.stdin.isTTY) out(ch);
}

function dispatch() {
  while (inbox.length && !exiting && mode !== 'busy') onChar(inbox.shift());
}

if (process.stdout.isTTY) out('\x1b[?2004h'); // bracketed paste on, like Claude Code / Codex
out('FakeAgent v1.0 ready.\n');
out('Commands: work N | ask | echo X | exit\n');
hook('SessionStart', { source: 'startup' });
prompt();

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  for (const ch of filterPaste(chunk)) inbox.push(ch);
  dispatch();
});
process.stdin.on('end', () => {
  // piped input finished: let queued work complete, then exit
  const wait = setInterval(() => {
    if (mode === 'line' && inbox.length === 0) {
      clearInterval(wait);
      finish(0);
    }
  }, 50);
});
