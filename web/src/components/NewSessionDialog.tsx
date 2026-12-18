import { useCallback, useEffect, useState } from 'react';
import type { FsListing, HistoryEntry, Profile } from '@shared/types';
import { api } from '../api';
import { closeDialog, focusSession, toast, useStore } from '../store';
import { alpha, fmtDuration, shortPath, toolLabel } from '../util';
import { Icon, Modal, ProfileChip } from './common';

const joinPath = (base: string, name: string) => {
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  return base.replace(/[\\/]+$/, '') + sep + name;
};

export function NewSessionDialog() {
  const profiles = useStore((s) => s.app?.profiles) ?? [];
  const home = useStore((s) => s.app?.home);
  const prefill = useStore((s) => s.newSessionPrefill);
  const visible = profiles.filter((p) => !p.hidden);
  const [profileId, setProfileId] = useState(prefill?.profileId ?? visible[0]?.id ?? '');
  const [mode, setMode] = useState<'new' | 'resume'>('new');
  const [cwd, setCwd] = useState(prefill?.cwd ?? '');
  const [count, setCount] = useState(1);
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[] | null>(null);
  const [histErr, setHistErr] = useState('');
  const [pickedHist, setPickedHist] = useState<HistoryEntry | null>(null);
  const profile = profiles.find((p) => p.id === profileId);
  const canResume = profile?.tool === 'claude';

  useEffect(() => {
    if (mode !== 'resume' || !profile || !canResume) return;
    setHistory(null); setHistErr(''); setPickedHist(null);
    api.history(profile.id).then(setHistory).catch((e) => setHistErr((e as Error).message));
  }, [mode, profileId]); // eslint-disable-line react-hooks/exhaustive-deps

  const create = async () => {
    if (!profile) return;
    const dir = mode === 'resume' ? pickedHist?.cwd : cwd;
    if (!dir) return;
    setBusy(true);
    try {
      const r = await api.createSessions({
        profileId: profile.id,
        cwd: dir,
        title: title.trim() || undefined,
        count: mode === 'resume' ? 1 : count,
        initialPrompt: mode === 'new' && prompt.trim() ? prompt : undefined,
        resumeToolSessionId: mode === 'resume' ? pickedHist?.toolSessionId : undefined,
      });
      closeDialog();
      if (r[0]) focusSession(r[0].id);
      toast(`Started ${r.length} ${profile.name} session${r.length === 1 ? '' : 's'}`, 'success');
    } catch (e) {
      toast(`Could not start: ${(e as Error).message}`, 'error');
    } finally { setBusy(false); }
  };

  const ready = mode === 'resume' ? !!pickedHist : !!cwd;

  return (
    <Modal
      title="New session"
      wide
      onClose={closeDialog}
      footer={
        <>
          <span className="foot-sum">{profile && <ProfileChip profile={profile} small />} <span className="muted">{mode === 'resume' ? pickedHist?.cwd && shortPath(pickedHist.cwd, home) : cwd && shortPath(cwd, home)}</span></span>
          <span className="spacer" />
          <button className="btn" onClick={closeDialog}>Cancel</button>
          <button className="btn primary" disabled={!ready || busy} onClick={() => void create()}>
            {mode === 'resume' ? 'Resume session' : count > 1 ? `Start ${count} sessions` : 'Start session'}
          </button>
        </>
      }
    >
      <div className="field-label">Profile — which account will run this</div>
      <div className="pcards" role="radiogroup" aria-label="Profile">
        {visible.map((p) => (
          <button key={p.id} role="radio" aria-checked={p.id === profileId} className={`pcard${p.id === profileId ? ' on' : ''}`} style={{ ['--pc' as string]: p.color, borderColor: p.id === profileId ? p.color : undefined, background: p.id === profileId ? alpha(p.color, 0.14) : undefined }} onClick={() => setProfileId(p.id)}>
            <i style={{ background: p.color }} />
            <span className="pc-name">{p.name}</span>
            <span className="pc-sub">{toolLabel(p.tool)}{p.configDir ? ` · ${shortPath(p.configDir, home)}` : ''}</span>
          </button>
        ))}
        {!visible.length && <div className="muted">No profiles found. Add one in Settings.</div>}
      </div>

      <div className="seg" role="tablist" aria-label="Mode">
        <button role="tab" aria-selected={mode === 'new'} className={mode === 'new' ? 'on' : ''} onClick={() => setMode('new')}>New</button>
        <button role="tab" aria-selected={mode === 'resume'} className={mode === 'resume' ? 'on' : ''} onClick={() => setMode('resume')}>Resume</button>
      </div>

      {mode === 'new' ? (
        <>
          <div className="field-label">Folder</div>
          <FolderPicker value={cwd} onChange={setCwd} />
          <div className="form-row">
            <label className="field"><span className="field-label">Sessions</span>
              <input type="number" min={1} max={12} value={count} onChange={(e) => setCount(Math.max(1, Math.min(12, Number(e.target.value) || 1)))} />
            </label>
            <label className="field grow"><span className="field-label">Title (optional)</span>
              <input value={title} placeholder="e.g. Fix login bug" onChange={(e) => setTitle(e.target.value)} />
            </label>
          </div>
          <label className="field"><span className="field-label">Initial prompt (optional)</span>
            <textarea rows={3} value={prompt} placeholder={`Sent to ${profile?.name ?? 'the agent'} once it starts`} onChange={(e) => setPrompt(e.target.value)} />
          </label>
        </>
      ) : !canResume ? (
        <div className="empty small">Resume is available for Claude profiles only.</div>
      ) : (
        <div className="history">
          {histErr && <div className="banner error">{histErr}</div>}
          {!history && !histErr && <div className="muted pad">Loading history…</div>}
          {history && !history.length && <div className="empty small">No past sessions for {profile?.name}.</div>}
          {history?.map((h) => (
            <button key={h.toolSessionId} className={`hist${pickedHist?.toolSessionId === h.toolSessionId ? ' on' : ''}`} onClick={() => setPickedHist(h)}>
              <span className="h-sum">{h.summary}</span>
              <span className="h-meta">{shortPath(h.cwd, home)} · {fmtDuration(Date.now() - h.updatedAt)} ago</span>
            </button>
          ))}
          <label className="field"><span className="field-label">Title (optional)</span>
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
        </div>
      )}
    </Modal>
  );
}

export function FolderPicker({ value, onChange }: { value: string; onChange: (p: string) => void }) {
  const [listing, setListing] = useState<FsListing | null>(null);
  const [typed, setTyped] = useState(value);
  const [err, setErr] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [mk, setMk] = useState<string | null>(null);

  const go = useCallback(async (p?: string) => {
    try {
      const l = await api.fs(p);
      setListing(l); setTyped(l.path); setErr('');
      onChange(l.path);
    } catch (e) { setErr((e as Error).message); }
  }, [onChange]);

  useEffect(() => { void go(value || undefined); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const doMk = async () => {
    if (!mk?.trim() || !listing) return;
    const p = joinPath(listing.path, mk.trim());
    try { await api.mkdir(p); setMk(null); await go(p); } catch (e) { setErr((e as Error).message); }
  };

  const dirs = listing?.entries.filter((e) => e.isDir && (showHidden || !e.name.startsWith('.'))) ?? [];
  return (
    <div className="fp">
      <div className="fp-bar">
        <button className="icon-btn" aria-label="Parent folder" disabled={!listing?.parent} onClick={() => listing?.parent && void go(listing.parent)}><Icon name="up" /></button>
        <button className="btn small" onClick={() => listing && void go(listing.home)}>Home</button>
        <input aria-label="Folder path" className="mono" value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void go(typed); } }} onBlur={() => typed !== listing?.path && void go(typed)} />
        <button className="btn small" onClick={() => setMk(mk === null ? '' : null)}><Icon name="plus" size={12} /> Folder</button>
      </div>
      {mk !== null && (
        <div className="fp-bar">
          <input autoFocus aria-label="New folder name" placeholder="New folder name" value={mk} onChange={(e) => setMk(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void doMk(); } if (e.key === 'Escape') { e.stopPropagation(); setMk(null); } }} />
          <button className="btn small primary" onClick={() => void doMk()}>Create</button>
        </div>
      )}
      {err && <div className="banner error">{err}</div>}
      {!!listing?.recents.length && (
        <div className="fp-recents">
          <span className="muted">Recent</span>
          {listing.recents.slice(0, 6).map((r) => <button key={r} className="rchip" title={r} onClick={() => void go(r)}>{shortPath(r, listing.home)}</button>)}
        </div>
      )}
      <div className="fp-list" role="listbox" aria-label="Folders">
        {dirs.map((e) => (
          <button key={e.name} role="option" aria-selected="false" className="fp-item" title={e.name} onClick={() => listing && void go(joinPath(listing.path, e.name))}>
            <Icon name="folder" size={14} /> <span className="fp-name">{e.name}</span>
          </button>
        ))}
        {listing && !dirs.length && <div className="muted pad small">No subfolders.</div>}
      </div>
      <label className="check small"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> Show hidden</label>
    </div>
  );
}
