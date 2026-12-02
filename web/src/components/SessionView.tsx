import { useEffect, useRef, useState } from 'react';
import type { Profile, Session } from '@shared/types';
import { api } from '../api';
import { focusSession, getState, setState, setTab, toast, useStore, type Tab } from '../store';
import { alpha, fmtDuration, fmtTokens, isWatchOnly, shortModel, shortPath } from '../util';
import { ConfirmModal, Icon, ProfileChip, StatusBadge, useNow } from './common';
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
      const r = await api.createSessions({ profileId: session.profileId, cwd: session.cwd, title: session.title, resumeToolSessionId: session.toolSessionId });
      if (r[0]) focusSession(r[0].id);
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
          <p className="muted">{ended ? 'This removes the ended session record and its history from the list.' : isWatchOnly(session) ? 'This only hides it here. The session keeps running in your terminal and comes back on its next activity.' : 'The agent process will be terminated. Claude sessions can be resumed later.'}</p>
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
  return (
    <div className="tabs" role="tablist" aria-label="Session views" onKeyDown={onKey}>
      {list.map((i) => (
        <button key={i.id} role="tab" aria-selected={tab === i.id} tabIndex={tab === i.id ? 0 : -1} className={`tab${tab === i.id ? ' active' : ''}`} onClick={() => setTab(session.id, i.id)}>
          {i.label}
        </button>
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

  return (
    <div className="panes">
      {openIds.map((id) => {
        const s = sessions.find((x) => x.id === id);
        if (!s) return null;
        return <TerminalPane key={id} session={s} profile={prof(s)} visible={id === focusedId && tab === 'terminal'} />;
      })}
      {focused && tab === 'chat' && <ChatPane key={focused.id} session={focused} profile={fp} visible />}
      {focused && tab === 'log' && <LogPane key={focused.id} session={focused} visible />}
      {focused && tab === 'terminal' && (
        <div className="term-composer" style={{ ['--pc' as string]: color }}>
          <Composer key={focused.id} session={focused} profile={fp} compact placeholder={`Message ${fp?.name ?? 'session'}…`} />
        </div>
      )}
      {!focused && <EmptyMain />}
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
