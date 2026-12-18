import { useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';
import type { Profile, Session } from '@shared/types';
import { api, droppedFrom, droppedPaths, isFileDrag } from '../api';
import { toast } from '../store';
import { wsInput } from '../ws';
import { alpha } from '../util';
import { Icon, StatusDot } from './common';

/**
 * Keys the agent itself uses, for when the box is empty and they have nothing to edit: Esc (interrupt), ↑/↓ (edit
 * queued messages), Ctrl+letter (Ctrl+X Ctrl+S sends a queued message now). Not Ctrl+C (twice quits Claude Code),
 * nor Ctrl+V/Z/Y, which paste and undo in the box.
 */
function keyForSession(e: KeyboardEvent): string | undefined {
  if (e.metaKey || e.altKey || e.shiftKey || e.nativeEvent.isComposing) return undefined;
  if (!e.ctrlKey) return { Escape: '\x1b', ArrowUp: '\x1b[A', ArrowDown: '\x1b[B' }[e.key];
  const letter = /^Key([A-Z])$/.exec(e.code)?.[1];
  if (!letter || 'CVZY'.includes(letter)) return undefined;
  return String.fromCharCode(letter.charCodeAt(0) - 64);
}

// Unsent text per session. The box must never carry a draft over to another session: it would be sent to the wrong agent.
const drafts = new Map<string, string>();

export function Composer({ session, profile, compact, placeholder }: { session: Session; profile?: Profile; compact?: boolean; placeholder?: string }) {
  const [text, setTextState] = useState(() => drafts.get(session.id) ?? '');
  // the draft map is updated directly, so an image upload that finishes after a switch still lands in its own session
  const id = session.id;
  const setText = (v: string | ((t: string) => string)) => {
    const next = typeof v === 'function' ? v(drafts.get(id) ?? '') : v;
    if (next) drafts.set(id, next);
    else drafts.delete(id);
    setTextState(next);
  };
  const [busy, setBusy] = useState(false);
  const ta = useRef<HTMLTextAreaElement>(null);
  const color = profile?.color ?? '#888';
  const ended = session.status === 'ended';

  // dropped or pasted files become paths in the message, at the cursor (images are attached by the agent)
  const insertFiles = (e: SyntheticEvent<HTMLTextAreaElement>, data: DataTransfer | null) => {
    const d = droppedFrom(data);
    if (!d) return;
    e.preventDefault();
    const at = e.currentTarget.selectionStart;
    droppedPaths(session.id, d)
      .then((p) => setText((t) => t.slice(0, at) + p + t.slice(at)))
      .catch((err: Error) => toast(`Could not add the file: ${err.message}`, 'error'));
  };

  // files picked with the attach button: uploaded like dropped ones, their paths put at the cursor
  const file = useRef<HTMLInputElement>(null);
  const attach = (list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (file.current) file.current.value = ''; // picking the same file again still fires a change
    if (!files.length) return;
    const at = ta.current?.selectionStart ?? text.length;
    droppedPaths(session.id, { paths: [], files, folders: [] })
      .then((p) => setText((t) => t.slice(0, at) + p + t.slice(at)))
      .then(() => ta.current?.focus())
      .catch((err: Error) => toast(`Could not add the file: ${err.message}`, 'error'));
  };

  const send = async () => {
    const v = text.trim();
    if (!v || busy || ended) return;
    setBusy(true);
    try {
      await api.sendInput(session.id, { text: v, submit: true });
      setText('');
      if (ta.current) ta.current.style.height = '';
    } catch (e) {
      toast(`Could not send to ${profile?.name ?? 'session'}: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
      ta.current?.focus();
    }
  };

  return (
    <div className={`composer${compact ? ' compact' : ''}`} style={{ ['--pc' as string]: color, borderColor: alpha(color, 0.75), background: `linear-gradient(0deg, ${alpha(color, 0.07)}, transparent)` }}>
      <div className="composer-to" title={`${profile?.name ?? ''} — ${session.title}`}>
        <span className="to-label">Sending to</span>
        <span className="to-profile"><i style={{ background: color }} />{profile?.name ?? 'Unknown'}</span>
        <span className="to-title">{session.title}</span>
        <StatusDot status={session.status} size={12} />
      </div>
      <div className="composer-row">
        <textarea
          ref={ta}
          value={text}
          rows={compact ? 1 : 2}
          disabled={ended}
          placeholder={ended ? 'Session ended' : placeholder ?? `Message ${profile?.name ?? 'session'} — Enter to send, Shift+Enter for newline`}
          aria-label={`Message to ${profile?.name ?? 'session'} (${session.title})`}
          onChange={(e) => {
            setText(e.target.value);
            e.target.style.height = 'auto';
            e.target.style.height = Math.min(e.target.scrollHeight, 180) + 'px';
          }}
          onPaste={(e) => insertFiles(e, e.clipboardData)}
          onDrop={(e) => insertFiles(e, e.dataTransfer)}
          onDragOver={(e) => { if (isFileDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); return; }
            const key = !text && !ended ? keyForSession(e) : undefined;
            if (key) { e.preventDefault(); wsInput(session.id, key); }
          }}
        />
        <input ref={file} type="file" multiple hidden onChange={(e) => attach(e.target.files)} />
        <button className="btn attach-btn" disabled={ended} onClick={() => file.current?.click()} aria-label="Attach files" title="Attach files (or drop them in the box)">
          <Icon name="clip" size={15} />
        </button>
        <button className="btn primary send-btn" style={{ background: color, borderColor: color }} disabled={!text.trim() || busy || ended} onClick={() => void send()} aria-label={`Send to ${profile?.name ?? 'session'}`}>
          <Icon name="send" size={14} /><span className="hide-narrow">Send</span>
        </button>
      </div>
    </div>
  );
}
