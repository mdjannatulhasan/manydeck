import { useMemo, useState } from 'react';
import type { Profile, Session } from '@shared/types';
import { api } from '../api';
import { focusSession, orderedSessions, setState, setTheme, toast, useStore } from '../store';
import { STATUS_LABEL, alpha, basename, fmtDuration } from '../util';
import { ConfirmModal, Icon, ProfileChip, StatusDot, useNow } from './common';
import { HINT } from '../shortcuts';

export function Sidebar() {
  const sessions = useStore((s) => s.sessions);
  const hiddenCount = useStore((s) => s.allSessions.length - s.sessions.length);
  const profiles = useStore((s) => s.app?.profiles);
  const focusedId = useStore((s) => s.focusedId);
  const open = useStore((s) => s.sidebarOpen);
  const theme = useStore((s) => s.theme);
  const [endedOpen, setEndedOpen] = useState(false);
  const [kill, setKill] = useState<Session | null>(null);

  const groups = useMemo(() => {
    const ps = profiles ?? [];
    const live = sessions.filter((s) => s.status !== 'ended');
    const m = new Map<string, Session[]>();
    for (const s of live) (m.get(s.profileId) ?? m.set(s.profileId, []).get(s.profileId)!).push(s);
    const out: { profile?: Profile; id: string; items: Session[] }[] = [];
    for (const p of ps) if (m.has(p.id)) out.push({ profile: p, id: p.id, items: m.get(p.id)!.sort((a, b) => a.createdAt - b.createdAt) });
    for (const [id, items] of m) if (!ps.find((p) => p.id === id)) out.push({ id, items });
    return out;
  }, [sessions, profiles]);
  const ended = useMemo(() => orderedSessions(sessions, profiles ?? []).filter((s) => s.status === 'ended'), [sessions, profiles]);
  const counts = useMemo(() => {
    const c = { needs_input: 0, working: 0, idle: 0 };
    for (const s of sessions) if (s.status in c) c[s.status as keyof typeof c]++;
    return c;
  }, [sessions]);

  const doKill = async () => {
    const s = kill!;
    setKill(null);
    try { await api.killSession(s.id, s.status === 'ended'); } catch (e) { toast(`Failed: ${(e as Error).message}`, 'error'); }
  };

  return (
    <>
      <div className={`scrim drawer-scrim${open ? ' show' : ''}`} onClick={() => setState({ sidebarOpen: false })} />
      <aside className={`sidebar${open ? ' open' : ''}`} aria-label="Sessions">
        <div className="sb-top">
          <div className="brand"><span className="logo" aria-hidden="true"><i /><i /><i /></span>manydeck</div>
          <span className="spacer" />
          <button className="icon-btn" aria-label={`Search logs (${HINT.search})`} title={`Search logs (${HINT.search})`} onClick={() => setState({ dialog: 'search' })}><Icon name="search" /></button>
          <button className="icon-btn" aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} title="Toggle theme" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}><Icon name={theme === 'dark' ? 'sun' : 'moon'} /></button>
          <button className="icon-btn" aria-label="Settings" title="Settings" onClick={() => setState({ dialog: 'settings' })}><Icon name="gear" /></button>
          <button className="icon-btn drawer-close" aria-label="Close sessions list" onClick={() => setState({ sidebarOpen: false })}><Icon name="x" /></button>
        </div>
        <button className="btn primary new-btn" onClick={() => setState({ dialog: 'new', sidebarOpen: false })}><Icon name="plus" size={14} /> New session</button>
        <div className="sb-summary" aria-label="Status summary">
          <span className="chip-n st-needs_input" title="Need input"><StatusDot status="needs_input" size={12} /> {counts.needs_input}</span>
          <span className="chip-n st-working" title="Working"><StatusDot status="working" size={12} /> {counts.working}</span>
          <span className="chip-n st-idle" title="Idle"><StatusDot status="idle" size={12} /> {counts.idle}</span>
        </div>
        <nav className="sb-list">
          {!groups.length && !ended.length && <div className="empty small">No sessions yet.</div>}
          {groups.map((g) => (
            <section key={g.id} className="group" aria-label={g.profile?.name ?? g.id}>
              <div className="group-head" style={{ ['--pc' as string]: g.profile?.color ?? '#888' }}>
                <i className="gchip" style={{ background: g.profile?.color ?? '#888' }} />
                <span className="gname">{g.profile?.name ?? g.id}</span>
                <span className="gtool">{g.profile?.tool}</span>
                <span className="gcount">{g.items.length}</span>
                <button className="icon-btn tiny" aria-label={`New ${g.profile?.name ?? ''} session`} title={`New ${g.profile?.name ?? ''} session`} onClick={() => setState({ dialog: 'new', newSessionPrefill: { profileId: g.id }, sidebarOpen: false })}><Icon name="plus" size={13} /></button>
              </div>
              {g.items.map((s) => (
                <Row key={s.id} s={s} color={g.profile?.color ?? '#888'} focused={s.id === focusedId} onKill={() => setKill(s)} />
              ))}
            </section>
          ))}
          {ended.length > 0 && (
            <section className="group ended-group">
              <button className="group-head ended-head" aria-expanded={endedOpen} onClick={() => setEndedOpen((v) => !v)}>
                <span className={`caret${endedOpen ? ' open' : ''}`}><Icon name="chevronr" size={12} /></span>
                <span className="gname">Ended</span>
                <span className="gcount">{ended.length}</span>
              </button>
              {endedOpen && ended.map((s) => {
                const p = profiles?.find((x) => x.id === s.profileId);
                return <Row key={s.id} s={s} color={p?.color ?? '#888'} profileName={p?.name} focused={s.id === focusedId} onKill={() => setKill(s)} />;
              })}
            </section>
          )}
          {hiddenCount > 0 && (
            <button className="hidden-note" onClick={() => setState({ dialog: 'settings', sidebarOpen: false })} title="Their profile is hidden in Settings › Profiles">
              {hiddenCount} session{hiddenCount === 1 ? '' : 's'} hidden · show in Settings
            </button>
          )}
        </nav>
      </aside>
      {kill && (
        <ConfirmModal title={kill.status === 'ended' ? 'Remove session?' : 'Kill session?'} confirmLabel={kill.status === 'ended' ? 'Remove' : 'Kill'} danger onConfirm={() => void doKill()} onCancel={() => setKill(null)}>
          <p><ProfileChip profile={profiles?.find((p) => p.id === kill.profileId)} small /> <strong>{kill.title}</strong></p>
          <p className="muted">{kill.status === 'ended' ? 'Removes the ended record.' : kill.origin === 'external' ? 'Only hides it here; the session keeps running in your terminal.' : 'The agent process will be terminated.'}</p>
        </ConfirmModal>
      )}
    </>
  );
}

function Row({ s, color, focused, onKill, profileName }: { s: Session; color: string; focused: boolean; onKill: () => void; profileName?: string }) {
  const now = useNow();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(s.title);
  const commit = async () => {
    setEditing(false);
    const t = title.trim();
    if (t && t !== s.title) {
      try { await api.renameSession(s.id, t); } catch (e) { toast(`Rename failed: ${(e as Error).message}`, 'error'); setTitle(s.title); }
    } else setTitle(s.title);
  };
  return (
    <div className={`row st-${s.status}${focused ? ' focused' : ''}${s.unread ? ' unread' : ''}`} style={{ ['--pc' as string]: color, background: focused ? alpha(color, 0.14) : undefined }}>
      <button className="row-main" aria-current={focused ? 'true' : undefined} onClick={() => focusSession(s.id)} onDoubleClick={() => { setTitle(s.title); setEditing(true); }}
        aria-label={`${profileName ? profileName + ': ' : ''}${s.title}, ${STATUS_LABEL[s.status]}${s.unread ? ', unread' : ''}`}>
        <span className="row-dot"><StatusDot status={s.status} /></span>
        <span className="row-text">
          {editing ? (
            <input className="title-input" autoFocus value={title} aria-label="Session title" onClick={(e) => e.stopPropagation()}
              onChange={(e) => setTitle(e.target.value)} onBlur={() => void commit()}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') void commit(); if (e.key === 'Escape') { setTitle(s.title); setEditing(false); } }} />
          ) : (
            <span className="row-title">{s.title}</span>
          )}
          <span className="row-sub">
            <span className={`stlabel st-${s.status}`}>{STATUS_LABEL[s.status]}</span>
            <span>· {fmtDuration(now - s.lastStatusChangeAt)}</span>
            <span className="row-cwd">· {profileName ? `${profileName} · ` : ''}{basename(s.cwd)}</span>
          </span>
        </span>
        {s.unread && <span className="unread-dot" aria-hidden="true" />}
      </button>
      <button className="icon-btn tiny row-act" aria-label={`Rename ${s.title}`} title="Rename" onClick={() => { setTitle(s.title); setEditing(true); }}><Icon name="edit" size={12} /></button>
      <button className="icon-btn tiny row-act" aria-label={`${s.status === 'ended' ? 'Remove' : 'Kill'} ${s.title}`} title={s.status === 'ended' ? 'Remove' : 'Kill'} onClick={onKill}><Icon name="x" size={12} /></button>
    </div>
  );
}
