import { useCallback, useEffect, useRef, useState } from 'react';
import type { Session } from '@shared/types';
import { api } from '../api';
import { useStore } from '../store';
import { Icon } from './common';

export function LogPane({ session, visible }: { session: Session; visible: boolean }) {
  const [lines, setLines] = useState<string[]>([]);
  const [start, setStart] = useState(1); // 1-based line number of lines[0]
  const [err, setErr] = useState('');
  const [auto, setAuto] = useState(true);
  const jump = useStore((s) => s.logJump);
  const box = useRef<HTMLDivElement>(null);
  const handled = useRef(0);
  const [hl, setHl] = useState<number | null>(null);
  const hasJump = jump && jump.sessionId === session.id;

  const load = useCallback(async (tail = 500, scrollEnd = false) => {
    try {
      const r = await api.log(session.id, tail);
      setLines(r.lines);
      setStart(r.startLine ?? 1);
      setErr('');
      if (scrollEnd) requestAnimationFrame(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight; });
      return r;
    } catch (e) { setErr((e as Error).message); return null; }
  }, [session.id]);

  useEffect(() => { if (visible && !hasJump) void load(500, true); }, [visible, load]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!visible || !auto || session.status === 'ended') return;
    const t = setInterval(() => {
      const el = box.current;
      const atEnd = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      void load(500, atEnd);
    }, 3000);
    return () => clearInterval(t);
  }, [visible, auto, load, session.status]);

  useEffect(() => {
    if (!visible || !jump || jump.sessionId !== session.id || handled.current === jump.nonce) return;
    handled.current = jump.nonce;
    setAuto(false);
    void load(5000).then((r) => {
      if (!r) return;
      let idx = jump.line - (r.startLine ?? 1);
      if (!(idx >= 0 && r.lines[idx] === jump.text)) {
        idx = r.lines.findIndex((l) => l === jump.text);
        if (idx < 0) idx = r.lines.findIndex((l) => l.toLowerCase().includes(jump.q.toLowerCase()));
      }
      if (idx >= 0) {
        setHl(idx);
        requestAnimationFrame(() => box.current?.querySelector(`[data-i="${idx}"]`)?.scrollIntoView({ block: 'center' }));
      }
    });
  }, [visible, jump, session.id, load]);

  const q = hasJump ? jump!.q.toLowerCase() : '';
  return (
    <div className="log-pane" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="log-bar">
        <span className="muted">Last {lines.length} lines · ANSI stripped</span>
        <span className="spacer" />
        <label className="check"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Auto-refresh</label>
        <button className="btn small" onClick={() => void load(500, true)}><Icon name="refresh" size={13} /> Refresh</button>
      </div>
      {err && <div className="banner error">{err}</div>}
      <div className="log-scroll" ref={box} tabIndex={0} aria-label="Session log">
        {lines.map((l, i) => (
          <div key={i} data-i={i} className={`log-line${hl === i ? ' hit' : ''}`}>
            <span className="ln">{start + i}</span>
            <span className="lt">{q && l.toLowerCase().includes(q) ? highlight(l, q) : l || ' '}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function highlight(l: string, q: string) {
  const i = l.toLowerCase().indexOf(q);
  return <>{l.slice(0, i)}<mark>{l.slice(i, i + q.length)}</mark>{l.slice(i + q.length)}</>;
}
