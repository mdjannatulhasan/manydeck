import { useEffect } from 'react';
import { focusSession, getState, nextAttentionId, orderedSessions, setState, useStore } from './store';
import { reconnectNow, wsFocus } from './ws';
import { Sidebar } from './components/Sidebar';
import { AttentionStrip } from './components/AttentionStrip';
import { Panes, SessionHeader, Tabs, useFocusSync } from './components/SessionView';
import { BroadcastBar } from './components/BroadcastBar';
import { ForwardPopover } from './components/ForwardPopover';
import { NewSessionDialog } from './components/NewSessionDialog';
import { SettingsDialog } from './components/SettingsDialog';
import { QuickSwitcher, SearchDialog } from './components/Switcher';
import { Toasts } from './components/common';
import { matchShortcut } from './shortcuts';

function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const act = matchShortcut(e);
      if (!act) return;
      e.preventDefault();
      const st = getState();
      if (act === 'switcher') setState({ dialog: st.dialog === 'switcher' ? null : 'switcher' });
      else if (act === 'search') setState({ dialog: st.dialog === 'search' ? null : 'search' });
      else if (act === 'broadcast') setState({ broadcastOpen: !st.broadcastOpen });
      else if (act === 'attention') {
        const id = nextAttentionId(st.sessions, st.focusedId);
        if (id) focusSession(id);
      } else {
        const list = orderedSessions(st.sessions, st.app?.profiles ?? []);
        if (!list.length) return;
        const i = list.findIndex((s) => s.id === st.focusedId);
        const n = act === 'next' ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
        focusSession(list[i < 0 ? 0 : n].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export default function App() {
  const loaded = useStore((s) => s.loaded);
  const conn = useStore((s) => s.conn);
  const dialog = useStore((s) => s.dialog);
  const toasts = useStore((s) => s.toasts);
  const focusedId = useStore((s) => s.focusedId);
  const sessions = useStore((s) => s.sessions);
  const profiles = useStore((s) => s.app?.profiles);
  useShortcuts();
  useFocusSync(wsFocus);

  const focused = sessions.find((s) => s.id === focusedId);
  const fp = profiles?.find((p) => p.id === focused?.profileId);


  if (!loaded) {
    return (
      <div className="boot">
        <div className="logo big" aria-hidden="true"><i /><i /><i /></div>
        <h1>manydeck</h1>
        <p className="muted">{conn === 'closed' ? 'Cannot reach the manydeck server. Retrying…' : 'Connecting…'}</p>
        {conn === 'closed' && (
          <>
            <p className="muted small">If this persists, reopen the URL printed by <code>manydeck</code> (it contains the access token).</p>
            <button className="btn" onClick={reconnectNow}>Retry now</button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="app">
      <Sidebar />
      <main className="main" style={{ ['--pc' as string]: fp?.color ?? 'transparent' }}>
        {conn !== 'open' && (
          <div className="banner disconnected" role="alert">
            <strong>Disconnected</strong> — {conn === 'connecting' ? 'reconnecting…' : 'waiting to reconnect. Terminals will re-attach automatically.'}
            <button className="btn small" onClick={reconnectNow}>Retry now</button>
          </div>
        )}
        <AttentionStrip />
        {focused && <SessionHeader session={focused} profile={fp} />}
        {focused && <Tabs session={focused} />}
        <Panes />
        <BroadcastBar />
      </main>
      {dialog === 'new' && <NewSessionDialog />}
      {dialog === 'settings' && <SettingsDialog />}
      {dialog === 'search' && <SearchDialog />}
      {dialog === 'switcher' && <QuickSwitcher />}
      <ForwardPopover />
      <Toasts toasts={toasts} />
    </div>
  );
}

