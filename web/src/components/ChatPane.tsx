import { useEffect, useRef } from 'react';
import type { ChatMessage, Profile, Session } from '@shared/types';
import { api } from '../api';
import { applyChat, setState, useStore } from '../store';
import { fmtTime, isWatchOnly } from '../util';
import { Markdown } from './Markdown';
import { Composer } from './Composer';

const EMPTY: ChatMessage[] = [];

export function ChatPane({ session, profile, visible }: { session: Session; profile?: Profile; visible: boolean }) {
  const msgs = useStore((s) => s.chats[session.id]) ?? EMPTY;
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const loaded = useRef(false);

  useEffect(() => {
    if (!visible || loaded.current) return;
    loaded.current = true;
    api.chat(session.id, 0).then((r) => applyChat(session.id, r.messages)).catch(() => { loaded.current = false; });
  }, [visible, session.id]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [msgs.length, visible]);

  const onMouseUp = (ev: React.MouseEvent) => {
    const sel = window.getSelection();
    const text = sel?.toString() ?? '';
    if (text.trim() && scroller.current && sel?.anchorNode && scroller.current.contains(sel.anchorNode)) {
      setState({ forward: { text, x: ev.clientX, y: ev.clientY, fromId: session.id } });
    }
  };

  return (
    <div className="chat-pane" style={{ display: visible ? 'flex' : 'none' }}>
      <div
        className="chat-scroll"
        ref={scroller}
        onMouseUp={onMouseUp}
        onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
      >
        {!msgs.length && <div className="empty">{isWatchOnly(session) && !session.transcriptPath ? 'This tool reports no status or transcript, so manydeck only knows that it is running.' : 'No chat messages yet.'}</div>}
        {msgs.map((m) => <Bubble key={m.id} m={m} profile={profile} />)}
      </div>
      {isWatchOnly(session)
        ? <div className="empty">Watch-only: this session runs in your own terminal. Type there, or end it and use Resume to control it from here.</div>
        : <Composer session={session} profile={profile} />}
    </div>
  );
}

function Bubble({ m, profile }: { m: ChatMessage; profile?: Profile }) {
  if (m.role === 'tool') {
    return (
      <details className="bubble tool">
        <summary><span className="tool-tag">{m.toolName ?? 'tool'}</span> <span className="muted">tool output</span></summary>
        <Markdown text={m.text} />
      </details>
    );
  }
  const who = m.role === 'user' ? 'You' : m.role === 'assistant' ? profile?.name ?? 'Assistant' : 'System';
  return (
    <div className={`bubble ${m.role}`} style={m.role === 'assistant' && profile ? { ['--pc' as string]: profile.color } : undefined}>
      <div className="bubble-meta"><span>{who}</span>{m.timestamp ? <time>{fmtTime(m.timestamp)}</time> : null}</div>
      <Markdown text={m.text} />
    </div>
  );
}
