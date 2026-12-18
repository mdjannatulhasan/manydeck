import { useEffect, useRef, useState } from 'react';
import type { Profile, Session } from '@shared/types';
import { api } from '../api';
import { LAYOUTS, focusSession, getState, gridSessions, setLayout, setState, setTab, toast, useStore, type Tab } from '../store';
import { alpha, fmtDuration, fmtTokens, isWatchOnly, shortModel, shortPath } from '../util';
import { ConfirmModal, Icon, ProfileChip, StatusBadge, StatusDot, useNow } from './common';
import { TerminalPane } from './TerminalPane';
import { ChatPane } from './ChatPane';
import { LogPane } from './LogPane';
import { Composer } from './Composer';
import { HINT } from '../shortcuts';

export function SessionHeader({ session, profile }: { session: Session; profile?: Profile }) {
  const home = useStore((s) => s.app?.home);
  const now = useNow();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(session.title);
  const [confirm, setConfirm] = useState(false);
  const color = profile?.color ?? '#888';
  const ended = session.status === 'ended';
  const killLabel = ended ? 'Remove' : isWatchOnly(session) ? 'Dismiss' : 'Kill';

  useEffect(() => setTitle(session.title), [session.title]);

  const commit = async () => {
    setEditing(false);
    const t = title.trim();
    if (t && t !== session.title) {
      try { await api.renameSession(session.id, t); } catch (e) { toast(`Rename failed: ${(e as Error).message}`, 'error'); setTitle(session.title); }
    } else setTitle(session.title);
  };

  const kill = async () => {
    setConfirm(false);
    try { await api.killSession(session.id, ended); } catch (e) { toast(`Failed: ${(e as Error).message}`, 'error'); }
  };

  const resume = async () => {
    try {
      await api.resumeSession(session.id);
    } catch (e) { toast(`Resume failed: ${(e as Error).message}`, 'error'); }
  };

  return (
    <header className="sv-head" style={{ background: `linear-gradient(90deg, ${alpha(color, 0.22)}, ${alpha(color, 0.05)} 70%)`, borderBottomColor: alpha(color, 0.55), ['--pc' as string]: color }}>
      <button className="icon-btn menu-btn" aria-label="Open sessions list" onClick={() => setState({ sidebarOpen: true })}><Icon name="menu" /></button>
      <div className="sv-main">
        <div className="sv-line1">
          <ProfileChip profile={profile} />
          {editing ? (
            <input
              className="title-input"
              autoFocus
              value={title}
              aria-label="Session title"
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => void commit()}
              onKeyDown={(e) => { if (e.key === 'Enter') void commit(); if (e.key === 'Escape') { setTitle(session.title); setEditing(false); } }}
            />
          ) : (
            <h1 className="sv-title" title="Double-click to rename" onDoubleClick={() => setEditing(true)}>{session.title}</h1>
          )}
          <button className="icon-btn" aria-label="Rename session" title="Rename" onClick={() => setEditing(true)}><Icon name="edit" size={14} /></button>
          <ModelInfo session={session} />
        </div>
        <div className="sv-line2">
          <StatusBadge session={session} />
          {session.statusReason && <span className="reason">{session.statusReason}</span>}
          <span className="muted">· {fmtDuration(now - session.lastStatusChangeAt)} in state</span>
          <span className="cwd" title={session.cwd}><Icon name="folder" size={12} /> {shortPath(session.cwd, home)}</span>
          {session.branch && <span className="cwd" title="Git branch checked out in this folder"><Icon name="branch" size={12} /> {session.branch}</span>}
          {session.origin === 'terminal' && <span className="tag" title="Started from your own terminal via manydeck run">from terminal</span>}
          {isWatchOnly(session) && <span className="tag" title="Started outside manydeck: status and chat only, no terminal and no input. Resume it from the dashboard to control it.">watch-only</span>}
        </div>
      </div>
      <div className="sv-actions">
        {ended && session.toolSessionId && <button className="btn small" onClick={() => void resume()}>Resume</button>}
        <button className="btn small danger-ghost" onClick={() => setConfirm(true)} aria-label={`${killLabel} session`}>
          <Icon name="trash" size={14} /><span className="hide-narrow">{killLabel}</span>
        </button>
      </div>
      {confirm && (
        <ConfirmModal title={`${killLabel} session?`} confirmLabel={killLabel} danger onConfirm={() => void kill()} onCancel={() => setConfirm(false)}>
          <p><ProfileChip profile={profile} small /> <strong>{session.title}</strong></p>
          <p className="muted">{ended ? 'This removes the ended session record and its history from the list.' : isWatchOnly(session) ? 'This only removes it from the dashboard. The session keeps running in your terminal; if you start it again later, it shows up again.' : 'The agent process will be terminated. Claude sessions can be resumed later.'}</p>
        </ConfirmModal>
      )}
    </header>
  );
}

function ModelInfo({ session: s }: { session: Session }) {
  if (!s.model && s.contextTokens === undefined) return null;
  const pct = s.contextTokens !== undefined && s.contextWindow ? Math.min(100, Math.round((s.contextTokens / s.contextWindow) * 100)) : undefined;
  const level = pct === undefined ? '' : pct >= 85 ? 'high' : pct >= 60 ? 'mid' : 'low';
  const ctxTitle = s.contextTokens === undefined ? '' :
    `Context: ${fmtTokens(s.contextTokens)} of ${s.contextWindow ? fmtTokens(s.contextWindow) : '?'} tokens` +
    (s.contextWindowEstimated ? ' (window size is a guess: Claude Code does not record it)' : '');
  return (
    <span className="model-info">
      {s.model && <span className="tag" title="Model of the last reply">{shortModel(s.model)}</span>}
      {s.effort && <span className="tag" title="Reasoning effort of the last reply">{s.effort}</span>}
      {pct !== undefined && (
        <span className={`ctx ctx-${level}`} title={ctxTitle}>
          <span className="ctx-bar"><span style={{ width: `${pct}%` }} /></span>
          {s.contextWindowEstimated ? '~' : ''}{pct}% ctx
        </span>
      )}
    </span>
  );
}

const NARROW = '(max-width: 760px)';
/** The chosen layout; small screens always show one session. */
function useLayout() {
  const layout = useStore((s) => s.layout);
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const mq = window.matchMedia(NARROW);
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return narrow ? 1 : layout;
}

export function Tabs({ session }: { session: Session }) {
  const watchOnly = isWatchOnly(session);
  const tab = useStore((s) => s.tabs[session.id]) ?? (watchOnly ? 'chat' : 'terminal');
  const hasChat = !!session.transcriptPath;
  const items: { id: Tab; label: string; show: boolean }[] = [
    { id: 'terminal', label: 'Terminal', show: !watchOnly },
    { id: 'chat', label: 'Chat', show: hasChat },
    { id: 'log', label: 'Log', show: !watchOnly },
  ];
  const list = items.filter((i) => i.show);
  const onKey = (e: React.KeyboardEvent) => {
    const i = list.findIndex((x) => x.id === tab);
    if (e.key === 'ArrowRight') setTab(session.id, list[(i + 1) % list.length].id);
    if (e.key === 'ArrowLeft') setTab(session.id, list[(i - 1 + list.length) % list.length].id);
  };
  const layout = useLayout();
  return (
    <div className="tabs">
      {layout === 1 ? (
        <div className="tab-list" role="tablist" aria-label="Session views" onKeyDown={onKey}>
          {list.map((i) => (
            <button key={i.id} role="tab" aria-selected={tab === i.id} tabIndex={tab === i.id ? 0 : -1} className={`tab${tab === i.id ? ' active' : ''}`} onClick={() => setTab(session.id, i.id)}>
              {i.label}
            </button>
          ))}
        </div>
      ) : (
        <span className="grid-hint muted">Grid · click a terminal to select it</span>
      )}
      <span className="spacer" />
      <LayoutPicker />
    </div>
  );
}

function LayoutPicker() {
  const layout = useStore((s) => s.layout);
  return (
    <div className="layout-pick" role="radiogroup" aria-label="Terminals on screen">
      <Icon name="grid" size={14} />
      {LAYOUTS.map((n) => (
        <button key={n} role="radio" aria-checked={layout === n} className={layout === n ? 'on' : ''} title={n === 1 ? 'One session' : `Grid of ${n} terminals`} onClick={() => setLayout(n)}>{n}</button>
      ))}
    </div>
  );
}

export function Panes() {
  const openIds = useStore((s) => s.openIds);
  const sessions = useStore((s) => s.sessions);
  const focusedId = useStore((s) => s.focusedId);
  const tabs = useStore((s) => s.tabs);
  const profiles = useStore((s) => s.app?.profiles);
  const focused = sessions.find((s) => s.id === focusedId);
  const rawTab = focusedId ? tabs[focusedId] ?? 'terminal' : 'terminal';
  // a watch-only session has no terminal and no log: it is always shown as chat
  const tab: Tab = focused && isWatchOnly(focused) ? 'chat' : rawTab === 'chat' && !focused?.transcriptPath ? 'terminal' : rawTab;
  const prof = (s: Session) => profiles?.find((p) => p.id === s.profileId);
  const fp = focused ? prof(focused) : undefined;
  const color = fp?.color ?? '#888';
  const layout = useLayout();
  const grid = layout > 1 ? gridSessions(sessions, profiles ?? [], focusedId, layout) : [];
  const gridMode = grid.length > 0;
  const slot = new Map(grid.map((s, i) => [s.id, i]));
  // terminals stay mounted (in one keyed list, so switching layouts never re-creates them); grid cells show the
  // terminal, or the chat for a watch-only session that has no terminal
  const termIds = openIds.concat(grid.map((s) => s.id).filter((id) => !openIds.includes(id)));
  const cols = layout <= 3 ? layout : layout === 4 ? 2 : layout === 6 ? 3 : 4;

  return (
    <div className={`panes${gridMode ? ' grid' : ''}`} style={gridMode ? { ['--cols' as string]: Math.min(cols, grid.length), ['--rows' as string]: Math.ceil(Math.min(layout, grid.length) / cols) } : undefined}>
      {termIds.map((id) => {
        const s = sessions.find((x) => x.id === id);
        if (!s) return null;
        const at = slot.get(id);
        const inGrid = at !== undefined;
        const shown = gridMode ? inGrid : id === focusedId && tab === 'terminal';
        const p = prof(s);
        return (
          <div key={id} className={`cell${gridMode && id === focusedId ? ' active' : ''}`} hidden={!shown} style={{ order: at, ['--pc' as string]: p?.color ?? '#888' }}
            onMouseDownCapture={() => { if (gridMode && getState().focusedId !== id) focusSession(id); }}>
            {gridMode && (
              <div className="cell-head">
                <StatusDot status={s.status} size={10} />
                <span className="cell-prof">{p?.name ?? s.profileId}</span>
                <span className="cell-title">{s.title}</span>
              </div>
            )}
            {gridMode && isWatchOnly(s)
              ? <ChatPane session={s} profile={p} visible={shown} />
              : !isWatchOnly(s) && <TerminalPane session={s} profile={p} visible={shown} active={shown && id === focusedId} />}
          </div>
        );
      })}
      {!gridMode && focused && tab === 'chat' && <ChatPane key={focused.id} session={focused} profile={fp} visible />}
      {!gridMode && focused && tab === 'log' && <LogPane key={focused.id} session={focused} visible />}
      {focused && (gridMode ? !isWatchOnly(focused) && slot.has(focused.id) : tab === 'terminal') && (
        <ComposerDock color={color}>
          <Composer key={focused.id} session={focused} profile={fp} compact placeholder={`Message ${fp?.name ?? 'session'}…`} />
        </ComposerDock>
      )}
      {!focused && <EmptyMain />}
    </div>
  );
}

/**
 * Holds the message box under a terminal. The box grows upward over the terminal instead of pushing it: a shorter
 * terminal is a resize, and programs like Claude Code redraw on every resize, leaving duplicated lines behind. The
 * dock has the fixed height of a one-line box (CSS), so the terminal size never depends on what you type.
 */
function ComposerDock({ color, children }: { color: string; children: React.ReactNode }) {
  return (
    <div className="term-composer" style={{ ['--pc' as string]: color }}>
      <div className="term-composer-inner">{children}</div>
    </div>
  );
}

function EmptyMain() {
  const n = useStore((s) => s.sessions.length);
  return (
    <div className="empty-main">
      <h2>{n ? 'Pick a session' : 'No sessions yet'}</h2>
      <p className="muted">{n ? `Choose one from the sidebar, or press ${HINT.switcher} to jump.` : 'Start your first agent session to begin.'}</p>
      <button className="btn primary" onClick={() => setState({ dialog: 'new' })}><Icon name="plus" size={14} /> New session</button>
    </div>
  );
}

export function useFocusSync(wsFocus: (id: string | null) => void) {
  const focusedId = useStore((s) => s.focusedId);
  const last = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const apply = () => {
      const id = document.hidden ? null : getState().focusedId;
      if (last.current !== id) { last.current = id; wsFocus(id); }
    };
    apply();
    document.addEventListener('visibilitychange', apply);
    return () => document.removeEventListener('visibilitychange', apply);
  }, [focusedId, wsFocus]);
  // re-send after reconnect
  const conn = useStore((s) => s.conn);
  useEffect(() => { if (conn === 'open') { last.current = undefined; wsFocus(document.hidden ? null : getState().focusedId); last.current = document.hidden ? null : getState().focusedId; } }, [conn, wsFocus]);
}
