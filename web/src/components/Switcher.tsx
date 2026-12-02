import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import type { SearchHit } from '@shared/types';
import { closeDialog, focusSession, orderedSessions, setState, useStore } from '../store';
import { STATUS_LABEL, basename, fuzzy, shortPath } from '../util';
import { Modal, StatusDot } from './common';
import { HINT } from '../shortcuts';

export function QuickSwitcher() {
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  const home = useStore((s) => s.app?.home);
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const list = useMemo(() => {
    const ps = profiles ?? [];
    return orderedSessions(sessions, ps).filter((s) => {
      const p = ps.find((x) => x.id === s.profileId);
      return fuzzy(q, `${s.title} ${p?.name ?? ''} ${s.cwd} ${STATUS_LABEL[s.status]}`);
    });
  }, [sessions, profiles, q]);
  const ul = useRef<HTMLUListElement>(null);
  useEffect(() => setI(0), [q]);
  useEffect(() => { ul.current?.children[i]?.scrollIntoView({ block: 'nearest' }); }, [i]);
  const go = (idx: number) => { const s = list[idx]; if (s) { closeDialog(); focusSession(s.id); } };
  return (
    <Modal title="Jump to session" onClose={closeDialog}>
      <input
        data-autofocus
        className="big-input"
        placeholder="Type a title, profile or folder…"
        aria-label="Filter sessions"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setI((v) => Math.min(list.length - 1, v + 1)); }
          if (e.key === 'ArrowUp') { e.preventDefault(); setI((v) => Math.max(0, v - 1)); }
          if (e.key === 'Enter') go(i);
        }}
      />
      <ul className="switch-list" ref={ul} role="listbox" aria-label="Sessions">
        {list.map((s, idx) => {
          const p = profiles?.find((x) => x.id === s.profileId);
          return (
            <li key={s.id} role="option" aria-selected={idx === i} className={idx === i ? 'sel' : ''} onMouseMove={() => setI(idx)} onClick={() => go(idx)} style={{ ['--pc' as string]: p?.color ?? '#888' }}>
              <StatusDot status={s.status} />
              <span className="sw-prof"><i style={{ background: p?.color }} />{p?.name}</span>
              <span className="sw-title">{s.title}</span>
              <span className="muted sw-cwd">{shortPath(s.cwd, home)}</span>
              <span className={`stlabel st-${s.status}`}>{STATUS_LABEL[s.status]}</span>
            </li>
          );
        })}
        {!list.length && <li className="empty small">No matching sessions.</li>}
      </ul>
    </Modal>
  );
}

export function SearchDialog() {
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setHits(null); setErr(''); return; }
    setBusy(true);
    const t = setTimeout(() => {
      api.search(term).then((h) => { setHits(h); setErr(''); }).catch((e) => setErr((e as Error).message)).finally(() => setBusy(false));
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  const grouped = useMemo(() => {
    const m = new Map<string, SearchHit[]>();
    for (const h of hits ?? []) (m.get(h.sessionId) ?? m.set(h.sessionId, []).get(h.sessionId)!).push(h);
    return [...m.entries()];
  }, [hits]);

  const jump = (h: SearchHit) => {
    closeDialog();
    setState({ logJump: { sessionId: h.sessionId, line: h.line, text: h.text, q: q.trim(), nonce: Date.now() } });
    focusSession(h.sessionId, 'log');
  };

  const mark = (text: string) => {
    const i = text.toLowerCase().indexOf(q.trim().toLowerCase());
    if (i < 0) return text;
    return <>{text.slice(0, i)}<mark>{text.slice(i, i + q.trim().length)}</mark>{text.slice(i + q.trim().length)}</>;
  };

  return (
    <Modal title="Search logs" wide onClose={closeDialog}>
      <input data-autofocus className="big-input" type="search" placeholder="Search across all session logs…" aria-label="Search logs" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="search-results">
        {busy && <div className="muted pad">Searching…</div>}
        {err && <div className="banner error">{err}</div>}
        {hits && !hits.length && !busy && <div className="empty small">No matches for “{q.trim()}”.</div>}
        {!hits && !busy && <div className="empty small">Type at least 2 characters. {HINT.search} opens this anywhere.</div>}
        {grouped.map(([sid, hs]) => {
          const s = sessions.find((x) => x.id === sid);
          const p = profiles?.find((x) => x.id === s?.profileId);
          return (
            <div key={sid} className="sr-group" style={{ ['--pc' as string]: p?.color ?? '#888' }}>
              <div className="sr-head">
                {s && <StatusDot status={s.status} size={12} />}
                <span className="sw-prof"><i style={{ background: p?.color }} />{p?.name ?? 'Unknown'}</span>
                <strong>{s?.title ?? sid}</strong>
                {s && <span className="muted">{basename(s.cwd)}</span>}
                <span className="gcount">{hs.length}</span>
              </div>
              {hs.slice(0, 8).map((h, i) => (
                <button key={i} className="sr-hit" onClick={() => jump(h)}><span className="ln">{h.line}</span><span className="lt">{mark(h.text)}</span></button>
              ))}
              {hs.length > 8 && <div className="muted pad small">+{hs.length - 8} more in this session</div>}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
