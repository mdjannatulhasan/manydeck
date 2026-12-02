import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { setState, toast, useStore } from '../store';
import { Icon, StatusDot } from './common';

export function ForwardPopover() {
  const fw = useStore((s) => s.forward);
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [submit, setSubmit] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => { setOpen(false); setText(fw?.text ?? ''); setPicked([]); setSubmit(false); }, [fw?.text, fw?.x, fw?.y]);

  useEffect(() => {
    if (!fw) return;
    const down = (e: PointerEvent) => { if (box.current && !box.current.contains(e.target as Node)) setState({ forward: null }); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setState({ forward: null }); };
    // delay so the mouseup that created us doesn't dismiss
    const t = setTimeout(() => document.addEventListener('pointerdown', down), 50);
    document.addEventListener('keydown', key);
    return () => { clearTimeout(t); document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key); };
  }, [fw]);

  const targets = useMemo(() => sessions.filter((s) => s.status !== 'ended' && s.origin !== 'external'), [sessions]);
  if (!fw) return null;

  const W = open ? 380 : 150;
  const left = Math.max(8, Math.min(fw.x + 8, window.innerWidth - W - 8));
  const top = Math.max(8, Math.min(fw.y + 12, window.innerHeight - (open ? 420 : 48)));
  const narrow = window.innerWidth < 520;

  const send = async () => {
    if (!picked.length || !text.trim()) return;
    setBusy(true);
    try {
      const r = await api.broadcast({ sessionIds: picked, text, submit });
      toast(`Forwarded to ${r.sent.length} session${r.sent.length === 1 ? '' : 's'}${r.failed.length ? `, ${r.failed.length} failed` : ''} ${submit ? '(sent with Enter)' : '(not submitted)'}`, r.failed.length ? 'error' : 'success');
      setState({ forward: null });
    } catch (e) {
      toast(`Forward failed: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); }
  };

  return (
    <div ref={box} className={`fwd${open ? ' open' : ''}`} style={narrow && open ? { left: 8, right: 8, top: 'auto', bottom: 8 } : { left, top }} role="dialog" aria-label="Forward selection">
      {!open ? (
        <button className="btn primary small" onClick={() => setOpen(true)}><Icon name="send" size={13} /> Forward to…</button>
      ) : (
        <>
          <div className="fwd-head"><strong>Forward selection to</strong><button className="icon-btn tiny" aria-label="Close" onClick={() => setState({ forward: null })}><Icon name="x" size={13} /></button></div>
          <div className="fwd-list">
            {targets.map((s) => {
              const p = profiles?.find((x) => x.id === s.profileId);
              const on = picked.includes(s.id);
              return (
                <label key={s.id} className={`fwd-item${on ? ' on' : ''}`} style={{ ['--pc' as string]: p?.color ?? '#888' }}>
                  <input type="checkbox" checked={on} onChange={() => setPicked((a) => (on ? a.filter((x) => x !== s.id) : [...a, s.id]))} />
                  <i style={{ background: p?.color }} />
                  <span className="fi-prof">{p?.name}</span>
                  <span className="fi-title">{s.title}{s.id === fw.fromId ? ' (source)' : ''}</span>
                  <StatusDot status={s.status} size={12} />
                </label>
              );
            })}
          </div>
          <textarea value={text} rows={5} onChange={(e) => setText(e.target.value)} aria-label="Text to forward (editable)" />
          <div className="fwd-foot">
            <label className="check" title="Off: the text is pasted without pressing Enter so you can review it in the target first.">
              <input type="checkbox" checked={submit} onChange={(e) => setSubmit(e.target.checked)} /> Send now (press Enter)
            </label>
            <button className="btn primary small" disabled={!picked.length || !text.trim() || busy} onClick={() => void send()}>Send to {picked.length || '…'}</button>
          </div>
        </>
      )}
    </div>
  );
}
