import { useMemo } from 'react';
import { focusSession, useStore } from '../store';
import { alpha, fmtDuration } from '../util';
import { StatusDot, useNow } from './common';
import { HINT } from '../shortcuts';

export function AttentionStrip() {
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  const focusedId = useStore((s) => s.focusedId);
  const now = useNow();
  const { needs, done } = useMemo(() => ({
    needs: sessions.filter((s) => s.status === 'needs_input').sort((a, b) => a.lastStatusChangeAt - b.lastStatusChangeAt),
    done: sessions.filter((s) => s.status === 'idle' && s.unread).sort((a, b) => b.lastStatusChangeAt - a.lastStatusChangeAt),
  }), [sessions]);

  const chip = (s: (typeof sessions)[number], kind: 'needs' | 'done') => {
    const p = profiles?.find((x) => x.id === s.profileId);
    const c = p?.color ?? '#888';
    return (
      <button key={s.id} className={`att-chip ${kind}${s.id === focusedId ? ' current' : ''}`} onClick={() => focusSession(s.id)}
        style={{ borderLeftColor: c, background: kind === 'needs' ? alpha('#ff4d4f', 0.12) : undefined }}
        aria-label={`${kind === 'needs' ? 'Needs input' : 'Finished'}: ${p?.name} ${s.title}. ${s.statusReason ?? ''}`}>
        <StatusDot status={s.status} size={14} />
        <span className="att-prof"><i style={{ background: c }} />{p?.name ?? '?'}</span>
        <span className="att-title">{s.title}</span>
        <span className="att-reason">{s.statusReason ?? (kind === 'needs' ? 'Needs input' : 'Finished')}</span>
        <span className="att-time">{fmtDuration(now - s.lastStatusChangeAt)}</span>
      </button>
    );
  };

  const any = needs.length + done.length > 0;
  return (
    <div className={`attention${needs.length ? ' alert' : ''}`} role="region" aria-label="Attention">
      <span className="att-label">{needs.length ? <><b>{needs.length}</b> need{needs.length === 1 ? 's' : ''} you</> : any ? 'Finished' : 'All quiet'}</span>
      <div className="att-chips">
        {needs.map((s) => chip(s, 'needs'))}
        {done.map((s) => chip(s, 'done'))}
        {!any && <span className="muted att-empty">No session is waiting for you.</span>}
      </div>
      <span className="att-hint hide-narrow">{HINT.attention} next</span>
    </div>
  );
}
