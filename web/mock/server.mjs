// Mock backend for manydeck web UI development. Implements the REST + WS contract from SPEC.md.
// Usage: node mock/server.mjs   (PORT=4777, MOCK_STATIC=1 freezes status changes for screenshots)
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 4777);
const STATIC = !!process.env.MOCK_STATIC;
const now = () => Date.now();
const min = 60_000;
let seq = 100;
const nid = (p = 'x') => `${p}${(seq++).toString(36)}`;

const profiles = [
  { id: 'claude-personal', name: 'Claude Personal', tool: 'claude', command: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: '/home/me/.claude' }, configDir: '/home/me/.claude', aliasName: 'claude', color: '#7c8cff', source: 'path', hooksInstalled: true },
  { id: 'claude-office', name: 'Claude Office', tool: 'claude', command: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: '/home/me/.claude-office' }, configDir: '/home/me/.claude-office', aliasName: 'claude-office', color: '#f2994a', source: 'alias', hooksInstalled: true },
  { id: 'claude-studio', name: 'Claude Studio', tool: 'claude', command: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: '/home/me/.claude-studio' }, configDir: '/home/me/.claude-studio', aliasName: 'ct', color: '#2dd4bf', source: 'alias', hooksInstalled: false },
  { id: 'codex', name: 'Codex', tool: 'codex', command: 'codex', args: [], env: {}, color: '#c084fc', source: 'path' },
  { id: 'gemini', name: 'Gemini', tool: 'gemini', command: 'gemini', args: [], env: {}, color: '#60a5fa', source: 'path' },
  { id: 'aider-old', name: 'Aider (old)', tool: 'aider', command: 'aider', args: [], env: {}, color: '#9ca3af', source: 'script', hidden: true },
];

const templates = [
  { id: 't1', name: 'Run tests & fix', text: 'Run the test suite, then fix any failures. Summarise what you changed.' },
  { id: 't2', name: 'Commit', text: 'Review the diff and create a conventional commit with a clear message.' },
  { id: 't3', name: 'Explain', text: 'Explain how this module works, focusing on the data flow.' },
];

const settings = { sound: true, desktopNotifications: false, shellWrapInstalled: false, autoInstallHooks: true, autoInstallShellWrap: true };

const sessions = [];
const logs = new Map(); // id -> string[] (ANSI-stripped lines)
const rings = new Map(); // id -> string (raw)
const chats = new Map(); // id -> ChatMessage[]

function mk(profileId, title, cwd, status, reason, ago, extra = {}) {
  const s = {
    id: nid('s'), profileId, title, cwd, status, statusReason: reason, backend: 'tmux', origin: 'dashboard',
    createdAt: now() - ago - 10 * min, lastActivityAt: now() - ago, lastStatusChangeAt: now() - ago, ...extra,
  };
  sessions.push(s);
  logs.set(s.id, []);
  rings.set(s.id, '');
  seedOutput(s);
  return s;
}

const C = { dim: '\x1b[2m', r: '\x1b[0m', g: '\x1b[32m', y: '\x1b[33m', b: '\x1b[36m', red: '\x1b[31m', bold: '\x1b[1m' };
const strip = (s) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

function emitRaw(id, raw) {
  rings.set(id, (rings.get(id) + raw).slice(-60000));
  const l = logs.get(id);
  for (const ln of strip(raw).split(/\r?\n/)) if (ln.trim()) l.push(ln);
  if (l.length > 4000) l.splice(0, l.length - 4000);
  broadcastTo(id, { t: 'output', sessionId: id, data: raw });
}

function seedOutput(s) {
  const p = profiles.find((x) => x.id === s.profileId);
  const lines = [
    `${C.bold}${p.name}${C.r} ${C.dim}v2.0.31 · ${s.cwd}${C.r}\r\n`,
    `\r\n${C.b}> ${C.r}${s.title}\r\n\r\n`,
    `${C.g}●${C.r} Reading src/index.ts\r\n`,
    `${C.g}●${C.r} Searching for usages of ${C.y}handleRequest${C.r} (14 matches)\r\n`,
    `${C.dim}  ⎿ src/server/app.ts:42${C.r}\r\n`,
    `${C.g}●${C.r} Editing src/server/app.ts\r\n`,
    `${C.dim}  ⎿ +12 -4 lines${C.r}\r\n`,
  ];
  if (s.status === 'needs_input') {
    lines.push(`\r\n${C.y}Do you want to proceed?${C.r}\r\n  ${C.b}❯ 1. Yes${C.r}\r\n    2. Yes, and don't ask again\r\n    3. No, and tell Claude what to do differently\r\n`);
  }
  if (s.status === 'idle') lines.push(`\r\n${C.g}✔ Finished${C.r} — all tests pass.\r\n${C.b}> ${C.r}`);
  if (s.status === 'ended') lines.push(`\r\n${C.dim}[process exited with code 0]${C.r}\r\n`);
  for (const l of lines) {
    rings.set(s.id, rings.get(s.id) + l);
    for (const ln of strip(l).split(/\r?\n/)) if (ln.trim()) logs.get(s.id).push(ln);
  }
  for (let i = 1; i <= 40; i++) logs.get(s.id).unshift(`earlier output line ${i} for ${s.title}`);
}

const md1 = (n) => `Here's what I found in **${n}**:\n\n- The handler is registered twice\n- \`handleRequest\` swallows errors\n\n\`\`\`ts\nexport async function handleRequest(req: Request) {\n  try {\n    return await route(req);\n  } catch (e) {\n    log.error(e); // TODO: rethrow\n  }\n}\n\`\`\`\n\nShall I fix it?`;

mk('claude-personal', 'API refactor', '/home/me/code/api', 'working', undefined, 40_000, { transcriptPath: '/tmp/t1.jsonl', toolSessionId: 'cs-1' });
mk('claude-office', 'Billing bug', '/home/me/work/billing', 'needs_input', 'Permission: Bash(npm test)', 3 * min, { transcriptPath: '/tmp/t2.jsonl', toolSessionId: 'cs-2', unread: true, origin: 'terminal' });
mk('claude-studio', 'Web compliance', '/home/me/studio/web', 'idle', 'Finished', 8 * min, { transcriptPath: '/tmp/t3.jsonl', toolSessionId: 'cs-3', unread: true });
mk('claude-studio', 'Form spam', '/home/me/studio/forms', 'needs_input', 'Asked a question', 70_000, { transcriptPath: '/tmp/t4.jsonl', toolSessionId: 'cs-4' });
mk('codex', 'Fix flaky tests', '/home/me/code/api', 'working', undefined, 20_000);
mk('gemini', 'Docs pass', '/home/me/code/docs', 'idle', 'Finished', 25 * min);
mk('claude-personal', 'Old spike', '/home/me/code/spike', 'ended', 'Exited', 3 * 60 * min, { exitCode: 0 });

for (const s of sessions.filter((x) => x.transcriptPath)) {
  chats.set(s.id, [
    { id: `${s.id}-1`, role: 'user', text: s.title + ' — please look into this and propose a fix.', timestamp: now() - 20 * min },
    { id: `${s.id}-2`, role: 'assistant', text: md1(s.title), timestamp: now() - 19 * min },
    { id: `${s.id}-3`, role: 'tool', toolName: 'Bash', text: '```\n$ npm test\n 12 passed, 1 failed\n```', timestamp: now() - 18 * min },
    { id: `${s.id}-4`, role: 'assistant', text: 'One test fails because of a **race** in the setup. I will patch it.\n\n> Note: this touches shared fixtures.\n\n1. Update fixture\n2. Re-run suite', timestamp: now() - 17 * min },
  ]);
}

const state = () => ({ version: '0.1.0-mock', platform: 'linux', tmuxAvailable: true, home: '/home/me', profiles, sessions, templates, settings });

// ---------- fake fs ----------
const fsTree = {
  '/': ['home', 'tmp', 'usr'],
  '/home': ['me'],
  '/home/me': ['code', 'work', 'studio', '.config', 'Documents', 'Downloads'],
  '/home/me/code': ['api', 'docs', 'spike', 'manydeck'],
  '/home/me/work': ['billing', 'infra'],
  '/home/me/studio': ['web', 'forms'],
};
const recents = ['/home/me/code/api', '/home/me/studio/web', '/home/me/work/billing'];
function listFs(p) {
  p = (p || '/home/me').replace(/\/+$/, '') || '/';
  const names = fsTree[p] ?? [];
  const parent = p === '/' ? null : p.split('/').slice(0, -1).join('/') || '/';
  return { path: p, parent, home: '/home/me', entries: names.map((n) => ({ name: n, isDir: true })).concat(p === '/home/me/code/api' ? [{ name: 'README.md', isDir: false }] : []), recents };
}

// ---------- WS ----------
const clients = new Set(); // {ws, attached:Set}
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function broadcastAll(msg) { for (const c of clients) send(c.ws, msg); }
function broadcastTo(id, msg) { for (const c of clients) if (c.attached.has(id)) send(c.ws, msg); }
const upsert = (s) => broadcastAll({ t: 'session', session: s });

function setStatus(s, status, reason) {
  if (s.status === status && s.statusReason === reason) return;
  s.status = status; s.statusReason = reason; s.lastStatusChangeAt = now(); s.lastActivityAt = now();
  if (status === 'needs_input' || status === 'idle') {
    if (!clients.size || ![...clients].some((c) => c.focus === s.id)) s.unread = true;
  }
  if (status === 'needs_input') emitRaw(s.id, `\r\n${C.y}Do you want to proceed?${C.r}\r\n  ${C.b}❯ 1. Yes${C.r}\r\n    2. No\r\n`);
  if (status === 'idle') emitRaw(s.id, `\r\n${C.g}✔ Finished${C.r}\r\n${C.b}> ${C.r}`);
  upsert(s);
}

const chatter = ['Reading file', 'Running tests', 'Searching codebase', 'Editing file', 'Thinking'];
setInterval(() => {
  for (const s of sessions) {
    if (s.status === 'working') {
      emitRaw(s.id, `${C.g}●${C.r} ${chatter[Math.floor(Math.random() * chatter.length)]} ${C.dim}src/mod${Math.floor(Math.random() * 90)}.ts${C.r}\r\n`);
      s.lastActivityAt = now();
    }
  }
}, 1200);

if (!STATIC) {
  setInterval(() => {
    const live = sessions.filter((s) => s.status !== 'ended');
    const s = live[Math.floor(Math.random() * live.length)];
    if (!s) return;
    if (s.status === 'working') setStatus(s, Math.random() < 0.5 ? 'needs_input' : 'idle', Math.random() < 0.5 ? 'Permission: Edit' : 'Finished');
    else setStatus(s, 'working', undefined);
  }, 15_000);
}

const wss = new WebSocketServer({ noServer: true });
wss.on('connection', (ws) => {
  const c = { ws, attached: new Set(), focus: null };
  clients.add(c);
  send(ws, { t: 'state', state: state() });
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.t === 'attach') {
      c.attached.add(m.sessionId);
      send(ws, { t: 'replay', sessionId: m.sessionId, data: rings.get(m.sessionId) ?? '' });
      const ch = chats.get(m.sessionId);
      if (ch) send(ws, { t: 'chat', sessionId: m.sessionId, messages: ch, reset: true });
    } else if (m.t === 'detach') c.attached.delete(m.sessionId);
    else if (m.t === 'input') {
      const s = sessions.find((x) => x.id === m.sessionId); if (!s) return;
      emitRaw(s.id, m.data === '\r' ? '\r\n' : m.data);
      if (m.data === '\r' && s.status !== 'ended') { setStatus(s, 'working'); if (!STATIC) setTimeout(() => setStatus(s, 'idle', 'Finished'), 4000); }
    } else if (m.t === 'focus') {
      c.focus = m.sessionId;
      const s = sessions.find((x) => x.id === m.sessionId);
      if (s?.unread) { s.unread = false; upsert(s); }
    }
  });
  ws.on('close', () => clients.delete(c));
});

// ---------- REST ----------
function body(req) {
  return new Promise((res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => { try { res(b ? JSON.parse(b) : {}); } catch { res({}); } });
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function pushText(id, text, submit) {
  const s = sessions.find((x) => x.id === id); if (!s) return false;
  emitRaw(id, `${C.b}> ${C.r}${text}\r\n`);
  const ch = chats.get(id);
  if (ch) {
    const m = { id: nid('m'), role: 'user', text, timestamp: now() };
    ch.push(m);
    broadcastTo(id, { t: 'chat', sessionId: id, messages: [m] });
    if (!STATIC) setTimeout(() => {
      const a = { id: nid('m'), role: 'assistant', text: `Got it — working on: *${text.slice(0, 60)}*`, timestamp: now() };
      ch.push(a); broadcastTo(id, { t: 'chat', sessionId: id, messages: [a] });
    }, 1500);
  }
  if (submit !== false && s.status !== 'ended') { setStatus(s, 'working'); if (!STATIC) setTimeout(() => setStatus(s, 'idle', 'Finished'), 5000); }
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const m = req.method;
  const b = m === 'GET' || m === 'HEAD' ? {} : await body(req);
  let r;
  if (p === '/api/state' && m === 'GET') return json(res, 200, state());
  if (p === '/api/profiles/rescan' && m === 'POST') return json(res, 200, profiles);
  if (p === '/api/profiles' && m === 'POST') {
    const pr = { id: (b.name || 'custom').toLowerCase().replace(/\W+/g, '-') + '-' + nid(''), args: [], env: {}, source: 'manual', color: '#94a3b8', tool: 'custom', command: 'sh', ...b };
    profiles.push(pr); broadcastAll({ t: 'profiles', profiles }); return json(res, 200, pr);
  }
  if ((r = p.match(/^\/api\/profiles\/([^/]+)(\/hooks|\/history)?$/))) {
    const pr = profiles.find((x) => x.id === r[1]);
    if (!pr) return json(res, 404, { error: 'not found' });
    if (r[2] === '/history') return json(res, 200, Array.from({ length: 6 }, (_, i) => ({ toolSessionId: `h-${i}`, cwd: ['/home/me/code/api', '/home/me/studio/web', '/home/me/work/billing'][i % 3], summary: ['Refactor auth middleware', 'Fix CSV export encoding', 'Why is the build slow?', 'Add dark mode toggle', 'Migrate to vitest', 'Investigate memory leak in worker'][i], updatedAt: now() - (i + 1) * 3 * 60 * min, transcriptPath: `/tmp/h${i}.jsonl` })));
    if (r[2] === '/hooks') { pr.hooksInstalled = m === 'POST'; broadcastAll({ t: 'profiles', profiles }); return json(res, 200, { ok: true }); }
    if (m === 'PATCH') { Object.assign(pr, b); broadcastAll({ t: 'profiles', profiles }); return json(res, 200, pr); }
    if (m === 'DELETE') { profiles.splice(profiles.indexOf(pr), 1); broadcastAll({ t: 'profiles', profiles }); return json(res, 200, { ok: true }); }
  }
  if (p === '/api/sessions' && m === 'POST') {
    const out = [];
    for (let i = 0; i < (b.count || 1); i++) {
      const s = mk(b.profileId, (b.title || 'New session') + (b.count > 1 ? ` #${i + 1}` : ''), b.cwd, 'starting', undefined, 0, b.resumeToolSessionId ? { toolSessionId: b.resumeToolSessionId } : {});
      out.push(s); upsert(s);
      setTimeout(() => { setStatus(s, b.initialPrompt ? 'working' : 'idle', b.initialPrompt ? undefined : 'Ready'); }, 1200);
    }
    return json(res, 200, out);
  }
  if ((r = p.match(/^\/api\/sessions\/([^/]+)(\/input|\/chat|\/log)?$/))) {
    const s = sessions.find((x) => x.id === r[1]);
    if (!s) return json(res, 404, { error: 'not found' });
    if (r[2] === '/input' && m === 'POST') { pushText(s.id, b.text, b.submit); return json(res, 200, { ok: true }); }
    if (r[2] === '/chat') { const ch = chats.get(s.id) ?? []; return json(res, 200, { messages: ch, nextLine: ch.length }); }
    if (r[2] === '/log') { const t = Number(url.searchParams.get('tail') || 500); const l = logs.get(s.id); return json(res, 200, { lines: l.slice(-t), startLine: Math.max(0, l.length - t) + 1 }); }
    if (m === 'PATCH') { if (b.title) s.title = b.title; upsert(s); return json(res, 200, s); }
    if (m === 'DELETE') {
      if (url.searchParams.get('forget') === '1' || s.status === 'ended') { sessions.splice(sessions.indexOf(s), 1); broadcastAll({ t: 'session-removed', id: s.id }); }
      else { s.exitCode = 0; setStatus(s, 'ended', 'Killed'); }
      return json(res, 200, { ok: true });
    }
  }
  if (p === '/api/broadcast' && m === 'POST') {
    const sent = [], failed = [];
    for (const id of b.sessionIds || []) (pushText(id, b.text, b.submit) ? sent : failed).push(id);
    return json(res, 200, { sent, failed });
  }
  if (p === '/api/search' && m === 'GET') {
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const hits = [];
    if (q) for (const [id, l] of logs) l.forEach((text, line) => { if (text.toLowerCase().includes(q) && hits.length < 200) hits.push({ sessionId: id, line, text }); });
    return json(res, 200, hits);
  }
  if (p === '/api/fs' && m === 'GET') return json(res, 200, listFs(url.searchParams.get('path')));
  if (p === '/api/fs/mkdir' && m === 'POST') {
    const parent = b.path.split('/').slice(0, -1).join('/') || '/';
    fsTree[parent] = [...(fsTree[parent] ?? []), b.path.split('/').pop()];
    fsTree[b.path] = [];
    return json(res, 200, { ok: true });
  }
  if (p === '/api/templates' && m === 'GET') return json(res, 200, templates);
  if (p === '/api/templates' && m === 'POST') { const t = { id: nid('t'), name: b.name, text: b.text }; templates.push(t); broadcastAll({ t: 'templates', templates }); return json(res, 200, t); }
  if ((r = p.match(/^\/api\/templates\/([^/]+)$/))) {
    const t = templates.find((x) => x.id === r[1]); if (!t) return json(res, 404, {});
    if (m === 'PATCH') Object.assign(t, b); else if (m === 'DELETE') templates.splice(templates.indexOf(t), 1);
    broadcastAll({ t: 'templates', templates }); return json(res, 200, t);
  }
  if (p === '/api/settings' && m === 'PATCH') { Object.assign(settings, b); broadcastAll({ t: 'settings', settings }); return json(res, 200, settings); }
  if (p === '/api/shell-wrap') { settings.shellWrapInstalled = m === 'POST'; broadcastAll({ t: 'settings', settings }); return json(res, 200, { files: ['~/.zshrc', '~/.manydeck/shell-init.sh'] }); }
  json(res, 404, { error: 'not found', path: p });
});
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/ws') return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
server.listen(PORT, '127.0.0.1', () => console.log(`manydeck mock on http://127.0.0.1:${PORT}${STATIC ? ' (static)' : ''}`));
