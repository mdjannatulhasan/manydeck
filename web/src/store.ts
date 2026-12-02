import { useSyncExternalStore } from 'react';
import type { AppState, ChatMessage, Profile, Session, Settings, Template } from '@shared/types';

export type Conn = 'connecting' | 'open' | 'closed';
export type Tab = 'terminal' | 'chat' | 'log';
export interface Toast { id: number; kind: 'info' | 'error' | 'success'; text: string }
export interface ForwardState { text: string; x: number; y: number; fromId?: string }
export interface LogJump { sessionId: string; line: number; text: string; q: string; nonce: number }

export interface StoreState {
  conn: Conn;
  loaded: boolean;
  app: Omit<AppState, 'sessions'> | null;
  sessions: Session[];
  focusedId: string | null;
  openIds: string[];
  tabs: Record<string, Tab>;
  chats: Record<string, ChatMessage[]>;
  theme: 'dark' | 'light';
  sidebarOpen: boolean;
  broadcastOpen: boolean;
  dialog: null | 'new' | 'settings' | 'search' | 'switcher';
  newSessionPrefill: { profileId?: string; cwd?: string } | null;
  forward: ForwardState | null;
  toasts: Toast[];
  logJump: LogJump | null;
  broadcastTargets: string[];
}

let state: StoreState = {
  conn: 'connecting',
  loaded: false,
  app: null,
  sessions: [],
  focusedId: (() => { try { return localStorage.getItem('md_focus'); } catch { return null; } })(),
  openIds: [],
  tabs: {},
  chats: {},
  theme: (() => { try { return (localStorage.getItem('md_theme') as 'dark' | 'light') || 'dark'; } catch { return 'dark'; } })(),
  sidebarOpen: false,
  broadcastOpen: false,
  dialog: null,
  newSessionPrefill: null,
  forward: null,
  toasts: [],
  logJump: null,
  broadcastTargets: [],
};

const listeners = new Set<() => void>();
export const getState = () => state;
export function setState(patch: Partial<StoreState> | ((s: StoreState) => Partial<StoreState>)) {
  const p = typeof patch === 'function' ? patch(state) : patch;
  state = { ...state, ...p };
  listeners.forEach((l) => l());
}
export function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
/** selectors MUST return stable references (state slices), never freshly built objects */
export function useStore<T>(sel: (s: StoreState) => T): T {
  return useSyncExternalStore(subscribe, () => sel(state), () => sel(state));
}

// ---------- derived helpers (not hooks) ----------
export const profilesOf = (s: StoreState): Profile[] => s.app?.profiles ?? [];
export const EMPTY_TEMPLATES: Template[] = [];

// ---------- actions ----------
let toastSeq = 1;
export function toast(text: string, kind: Toast['kind'] = 'info', ms = 4500) {
  const id = toastSeq++;
  setState((s) => ({ toasts: [...s.toasts, { id, kind, text }] }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), ms);
}

export function applyFullState(a: AppState) {
  const { sessions, ...rest } = a;
  setState((s) => {
    const ids = new Set(sessions.map((x) => x.id));
    let focusedId = s.focusedId && ids.has(s.focusedId) ? s.focusedId : null;
    if (!focusedId && !s.loaded) focusedId = pickInitialFocus(sessions);
    return {
      app: rest,
      sessions,
      loaded: true,
      focusedId,
      openIds: s.openIds.filter((i) => ids.has(i)).concat(focusedId && !s.openIds.includes(focusedId) ? [focusedId] : []),
    };
  });
}

function pickInitialFocus(sessions: Session[]): string | null {
  const needs = sessions.find((x) => x.status === 'needs_input');
  return (needs ?? sessions.find((x) => x.status !== 'ended') ?? sessions[0])?.id ?? null;
}

export function upsertSession(sess: Session) {
  setState((s) => {
    const i = s.sessions.findIndex((x) => x.id === sess.id);
    const sessions = s.sessions.slice();
    if (i >= 0) sessions[i] = sess; else sessions.push(sess);
    return { sessions };
  });
}

export function removeSession(id: string) {
  setState((s) => ({
    sessions: s.sessions.filter((x) => x.id !== id),
    openIds: s.openIds.filter((x) => x !== id),
    focusedId: s.focusedId === id ? null : s.focusedId,
    broadcastTargets: s.broadcastTargets.filter((x) => x !== id),
  }));
}

export function patchApp(p: { profiles?: Profile[]; templates?: Template[]; settings?: Settings }) {
  setState((s) => (s.app ? { app: { ...s.app, ...p } } : {}));
}

export function applyChat(sessionId: string, messages: ChatMessage[], reset?: boolean) {
  setState((s) => {
    const cur = reset ? [] : s.chats[sessionId] ?? [];
    const seen = new Set(cur.map((m) => m.id));
    const merged = cur.concat(messages.filter((m) => !seen.has(m.id)));
    return { chats: { ...s.chats, [sessionId]: merged } };
  });
}

export function focusSession(id: string | null, tab?: Tab) {
  setState((s) => ({
    focusedId: id,
    openIds: id && !s.openIds.includes(id) ? [...s.openIds, id] : s.openIds,
    tabs: id && tab ? { ...s.tabs, [id]: tab } : s.tabs,
    sidebarOpen: false,
    dialog: s.dialog === 'switcher' ? null : s.dialog,
  }));
  try { if (id) localStorage.setItem('md_focus', id); } catch { /* ignore */ }
}

export function setTab(id: string, tab: Tab) {
  setState((s) => ({ tabs: { ...s.tabs, [id]: tab } }));
}

export function setTheme(theme: 'dark' | 'light') {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('md_theme', theme); } catch { /* ignore */ }
  setState({ theme });
}

export const openDialog = (dialog: StoreState['dialog']) => setState({ dialog });
export const closeDialog = () => setState({ dialog: null, newSessionPrefill: null });

/** ordered list of sessions as shown in the sidebar (non-ended grouped by profile order, then ended) */
export function orderedSessions(sessions: Session[], profiles: Profile[]): Session[] {
  const order = new Map(profiles.map((p, i) => [p.id, i]));
  const live = sessions.filter((s) => s.status !== 'ended');
  const ended = sessions.filter((s) => s.status === 'ended');
  const cmp = (a: Session, b: Session) => (order.get(a.profileId) ?? 99) - (order.get(b.profileId) ?? 99) || a.createdAt - b.createdAt;
  return live.sort(cmp).concat(ended.sort((a, b) => b.lastStatusChangeAt - a.lastStatusChangeAt));
}

export function nextAttentionId(sessions: Session[], from: string | null): string | null {
  const att = sessions.filter((s) => s.status === 'needs_input').sort((a, b) => a.lastStatusChangeAt - b.lastStatusChangeAt);
  if (!att.length) return null;
  const i = att.findIndex((s) => s.id === from);
  return att[(i + 1) % att.length].id;
}
