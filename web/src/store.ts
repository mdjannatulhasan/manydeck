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
  /** every session the server knows */
  allSessions: Session[];
  /** sessions shown in the UI: those whose profile is not hidden in Settings */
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
  layout: Layout;
  fontSizes: Record<string, number>;
}

export const LAYOUTS = [1, 2, 3, 4, 6, 8] as const;
export type Layout = (typeof LAYOUTS)[number];
export const FONT_DEFAULT = 13;
export const FONT_MIN = 8;
export const FONT_MAX = 28;

function load<T>(key: string, fallback: T, ok: (v: unknown) => boolean): T {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null') as unknown;
    return v !== null && ok(v) ? (v as T) : fallback;
  } catch { return fallback; }
}
function save(key: string, v: unknown) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* ignore */ }
}

let state: StoreState = {
  conn: 'connecting',
  loaded: false,
  app: null,
  allSessions: [],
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
  layout: load<Layout>('md_layout', 1, (v) => (LAYOUTS as readonly unknown[]).includes(v)),
  fontSizes: load<Record<string, number>>('md_fonts', {}, (v) => typeof v === 'object' && !Array.isArray(v)),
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
    const shown = visibleOf(sessions, rest.profiles);
    const ids = new Set(shown.map((x) => x.id));
    let focusedId = s.focusedId && ids.has(s.focusedId) ? s.focusedId : null;
    if (!focusedId && !s.loaded) focusedId = pickInitialFocus(shown);
    return {
      app: rest,
      allSessions: sessions,
      sessions: shown,
      loaded: true,
      focusedId,
      openIds: s.openIds.filter((i) => ids.has(i)).concat(focusedId && !s.openIds.includes(focusedId) ? [focusedId] : []),
    };
  });
}

function visibleOf(all: Session[], profiles: Profile[]): Session[] {
  const hidden = new Set(profiles.filter((p) => p.hidden).map((p) => p.id));
  return hidden.size ? all.filter((s) => !hidden.has(s.profileId)) : all;
}

/** Recompute the shown sessions after the session list or the profiles change; drops hidden ones from focus. */
function withVisible(s: StoreState, all: Session[], profiles = s.app?.profiles ?? []): Partial<StoreState> {
  const sessions = visibleOf(all, profiles);
  const ids = new Set(sessions.map((x) => x.id));
  // a focused session that just got hidden hands focus to another one; one that was removed leaves none
  const hid = s.focusedId !== null && !ids.has(s.focusedId) && all.some((x) => x.id === s.focusedId);
  const focusedId = s.focusedId && ids.has(s.focusedId) ? s.focusedId : hid ? pickInitialFocus(sessions) : null;
  return {
    allSessions: all,
    sessions,
    openIds: s.openIds.filter((i) => ids.has(i)).concat(focusedId && !s.openIds.includes(focusedId) ? [focusedId] : []),
    focusedId,
    broadcastTargets: s.broadcastTargets.filter((i) => ids.has(i)),
  };
}

export function isShown(id: string): boolean {
  return state.sessions.some((s) => s.id === id);
}

function pickInitialFocus(sessions: Session[]): string | null {
  const needs = sessions.find((x) => x.status === 'needs_input');
  return (needs ?? sessions.find((x) => x.status !== 'ended') ?? sessions[0])?.id ?? null;
}

export function upsertSession(sess: Session) {
  setState((s) => {
    const i = s.allSessions.findIndex((x) => x.id === sess.id);
    const all = s.allSessions.slice();
    if (i >= 0) all[i] = sess; else all.push(sess);
    return withVisible(s, all);
  });
}

export function removeSession(id: string) {
  setState((s) => withVisible(s, s.allSessions.filter((x) => x.id !== id)));
  if (id in state.fontSizes) {
    const { [id]: _gone, ...rest } = state.fontSizes;
    setState({ fontSizes: rest });
    save('md_fonts', rest);
  }
}

export function patchApp(p: { profiles?: Profile[]; templates?: Template[]; settings?: Settings }) {
  setState((s) => (s.app ? { app: { ...s.app, ...p }, ...(p.profiles ? withVisible(s, s.allSessions, p.profiles) : {}) } : {}));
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

export function setLayout(layout: Layout) {
  save('md_layout', layout);
  setState({ layout });
}

export function setFontSize(id: string, size: number) {
  const n = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(size)));
  const { [id]: _old, ...rest } = state.fontSizes;
  const fontSizes = n === FONT_DEFAULT ? rest : { ...rest, [id]: n };
  save('md_fonts', fontSizes);
  setState({ fontSizes });
}

/**
 * Sessions shown in the grid: live sessions in sidebar order, split into pages of `size` (the last page is filled
 * from the one before); the page holding the focused session is shown, so picking a session always brings it on screen.
 */
export function gridSessions(sessions: Session[], profiles: Profile[], focusedId: string | null, size: number): Session[] {
  const live = orderedSessions(sessions, profiles).filter((s) => s.status !== 'ended');
  const at = Math.max(0, live.findIndex((s) => s.id === focusedId));
  const start = Math.min(Math.floor(at / size) * size, Math.max(0, live.length - size)); // last page stays full
  return live.slice(start, start + size);
}
