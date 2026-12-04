import type { ClientMsg, ServerMsg } from '@shared/types';
import {
  applyChat, applyFullState, getState, patchApp, removeSession, setState, upsertSession,
} from './store';
import { termHandle } from './termbus';
import { onSessionChange } from './notify';

let sock: WebSocket | null = null;
let attempt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = false;
const attached = new Map<string, { cols: number; rows: number }>();
let focusId: string | null = null;

function url() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${location.host}/ws`;
}

export function wsSend(m: ClientMsg) {
  if (sock && sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(m));
}

export function wsAttach(sessionId: string, cols: number, rows: number) {
  attached.set(sessionId, { cols, rows });
  wsSend({ t: 'attach', sessionId, cols, rows });
}
/**
 * The terminal for this session is attached but not on screen: re-attaches after a reconnect must not send its
 * (stale) size, or the session is resized and its program redraws. A later wsResize from a visible terminal sets it.
 */
export function wsBackground(sessionId: string) {
  if (attached.has(sessionId)) attached.set(sessionId, { cols: 0, rows: 0 });
}
export function wsDetach(sessionId: string) {
  attached.delete(sessionId);
  wsSend({ t: 'detach', sessionId });
}
export function wsResize(sessionId: string, cols: number, rows: number) {
  if (attached.has(sessionId)) attached.set(sessionId, { cols, rows });
  wsSend({ t: 'resize', sessionId, cols, rows });
}
export function wsInput(sessionId: string, data: string) {
  wsSend({ t: 'input', sessionId, data });
}
export function wsFocus(id: string | null) {
  focusId = id;
  wsSend({ t: 'focus', sessionId: id });
}

function handle(m: ServerMsg) {
  switch (m.t) {
    case 'state': applyFullState(m.state); break;
    case 'session': {
      const prev = getState().allSessions.find((s) => s.id === m.session.id);
      upsertSession(m.session);
      onSessionChange(prev, m.session);
      break;
    }
    case 'session-removed': removeSession(m.id); break;
    case 'profiles': patchApp({ profiles: m.profiles }); break;
    case 'templates': patchApp({ templates: m.templates }); break;
    case 'settings': patchApp({ settings: m.settings }); break;
    case 'replay': termHandle(m.sessionId)?.reset(m.data, m.cols, m.rows); break;
    case 'size': termHandle(m.sessionId)?.size(m.cols, m.rows); break;
    case 'output': termHandle(m.sessionId)?.write(m.data); break;
    case 'chat': applyChat(m.sessionId, m.messages, m.reset); break;
  }
}

function connect() {
  if (stopped) return;
  setState({ conn: 'connecting' });
  const ws = new WebSocket(url());
  sock = ws;
  ws.onopen = () => {
    attempt = 0;
    setState({ conn: 'open' });
    for (const [sessionId, { cols, rows }] of attached) ws.send(JSON.stringify({ t: 'attach', sessionId, cols, rows } satisfies ClientMsg));
    if (focusId) ws.send(JSON.stringify({ t: 'focus', sessionId: focusId } satisfies ClientMsg));
  };
  ws.onmessage = (ev) => {
    try { handle(JSON.parse(String(ev.data)) as ServerMsg); } catch (e) { console.error('bad ws message', e); }
  };
  ws.onclose = () => {
    if (sock === ws) sock = null;
    setState({ conn: 'closed' });
    if (stopped) return;
    const delay = Math.min(8000, 400 * 2 ** attempt++) + Math.random() * 250;
    timer = setTimeout(connect, delay);
  };
  ws.onerror = () => ws.close();
}

export function startWs() {
  stopped = false;
  connect();
}
export function reconnectNow() {
  clearTimeout(timer);
  attempt = 0;
  if (!sock) connect();
}
export function stopWs() {
  stopped = true;
  clearTimeout(timer);
  sock?.close();
}
