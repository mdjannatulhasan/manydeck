import { useMemo, useState } from 'react';
import { api } from '../api';
import { setState, toast, useStore } from '../store';
import { alpha } from '../util';
import { ConfirmModal, Icon, ProfileChip, StatusDot } from './common';
import { HINT } from '../shortcuts';

export function BroadcastBar() {
  const open = useStore((s) => s.broadcastOpen);
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  const templates = useStore((s) => s.app?.templates);
  const targets = useStore((s) => s.broadcastTargets);
  const [text, setText] = useState('');
  const [submit, setSubmit] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  const live = useMemo(() => sessions.filter((s) => s.status !== 'ended' && s.origin !== 'external'), [sessions]);
  const setTargets = (t: string[]) => setState({ broadcastTargets: t });
  const toggle = (id: string) => setTargets(targets.includes(id) ? targets.filter((x) => x !== id) : [...targets, id]);
  const profileIds = useMemo(() => [...new Set(live.map((s) => s.profileId))], [live]);
  const sel = live.filter((s) => targets.includes(s.id));

  if (!open) {
    return (
      <button className="bc-toggle" onClick={() => setState({ broadcastOpen: true })} aria-label="Open broadcast bar">
        <Icon name="broadcast" size={14} /> Broadcast to several sessions<kbd className="hide-narrow">{HINT.broadcast}</kbd>
      </button>
    );
  }

  const doSend = async () => {
    setConfirm(false);
    setBusy(true);
    try {
      const r = await api.broadcast({ sessionIds: sel.map((s) => s.id), text, submit });
      if (r.failed.length) toast(`Sent to ${r.sent.length}, failed for ${r.failed.length}`, 'error');
      else toast(`Sent to ${r.sent.length} session${r.sent.length === 1 ? '' : 's'}`, 'success');
      if (r.sent.length) setText('');
    } catch (e) {
      toast(`Broadcast failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); }
  };
  const trySend = () => {
    if (!text.trim() || !sel.length || busy) return;
    if (sel.length > 1) setConfirm(true); else void doSend();
  };

  const single = sel.length === 1 ? profiles?.find((p) => p.id === sel[0].profileId) : undefined;

  return (
    <section className="bcast" aria-label="Broadcast">
      <div className="bc-head">
        <strong><Icon name="broadcast" size={14} /> Broadcast</strong>
        <span className="bc-quick">
          <button className="btn small" onClick={() => setTargets(live.filter((s) => s.status === 'idle').map((s) => s.id))}>All idle</button>
          <button className="btn small" onClick={() => setTargets(live.map((s) => s.id))}>All live</button>
          {profileIds.map((pid) => {
            const p = profiles?.find((x) => x.id === pid);
            return (
              <button key={pid} className="btn small" style={{ borderColor: alpha(p?.color ?? '#888', 0.6) }} onClick={() => setTargets(live.filter((s) => s.profileId === pid).map((s) => s.id))} title={`Select all ${p?.name} sessions`}>
                <i className="dotc" style={{ background: p?.color }} />{p?.name}
              </button>
            );
          })}
          <button className="btn small ghost" onClick={() => setTargets([])} disabled={!targets.length}>Clear</button>
        </span>
        <span className="spacer" />
        <button className="icon-btn" aria-label="Close broadcast bar" onClick={() => setState({ broadcastOpen: false })}><Icon name="chevron" /></button>
      </div>
      <div className="bc-targets" role="group" aria-label="Broadcast targets">
        {live.map((s) => {
          const p = profiles?.find((x) => x.id === s.profileId);
          const on = targets.includes(s.id);
          return (
            <button key={s.id} className={`tchip${on ? ' on' : ''}`} aria-pressed={on} onClick={() => toggle(s.id)} style={{ ['--pc' as string]: p?.color ?? '#888', background: on ? alpha(p?.color ?? '#888', 0.22) : undefined, borderColor: on ? p?.color : undefined }}>
              <span className="tick" aria-hidden="true">{on ? '✓' : ''}</span>
              <StatusDot status={s.status} size={12} />
              <span className="t-prof">{p?.name}</span>
              <span className="t-title">{s.title}</span>
            </button>
          );
        })}
        {!live.length && <span className="muted">No live sessions.</span>}
      </div>
      <div className="bc-compose">
        <textarea
          rows={2}
          value={text}
          aria-label="Broadcast message"
          placeholder={sel.length ? `Message to ${sel.length} session${sel.length === 1 ? '' : 's'} — Ctrl+Enter to send` : 'Pick target sessions above, then type a message'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); trySend(); } }}
        />
        <div className="bc-side">
          <select aria-label="Insert template" value="" onChange={(e) => { const t = templates?.find((x) => x.id === e.target.value); if (t) setText((v) => (v ? v + '\n' : '') + t.text); }}>
            <option value="">Templates…</option>
            {templates?.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <label className="check"><input type="checkbox" checked={submit} onChange={(e) => setSubmit(e.target.checked)} /> Press Enter after</label>
          <button className="btn primary" disabled={!text.trim() || !sel.length || busy} onClick={trySend}>
            <Icon name="send" size={14} /> {single ? `Send to ${single.name}` : `Send to ${sel.length}`}
          </button>
        </div>
      </div>
      {confirm && (
        <ConfirmModal title={`Send to ${sel.length} sessions?`} confirmLabel={`Send to ${sel.length}`} onConfirm={() => void doSend()} onCancel={() => setConfirm(false)}>
          <ul className="confirm-list">
            {sel.map((s) => (
              <li key={s.id}><ProfileChip profile={profiles?.find((p) => p.id === s.profileId)} small /> <span>{s.title}</span></li>
            ))}
          </ul>
          <pre className="confirm-msg">{text}</pre>
          <p className="muted">{submit ? 'Enter will be pressed in each session.' : 'Text will be pasted without pressing Enter.'}</p>
        </ConfirmModal>
      )}
    </section>
  );
}
