import type { Session } from '@shared/types';
import { getState, focusSession, isShown, profilesOf, subscribe } from './store';
import { STATUS_LABEL } from './util';

let audio: AudioContext | null = null;

export function beep(kind: 'attention' | 'done' = 'attention') {
  try {
    audio ??= new AudioContext();
    if (audio.state === 'suspended') void audio.resume();
    const t0 = audio.currentTime;
    const notes = kind === 'attention' ? [880, 660] : [660];
    notes.forEach((f, i) => {
      const o = audio!.createOscillator();
      const g = audio!.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.14);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + i * 0.14 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.14 + 0.22);
      o.connect(g).connect(audio!.destination);
      o.start(t0 + i * 0.14);
      o.stop(t0 + i * 0.14 + 0.25);
    });
  } catch { /* audio unavailable */ }
}

export function notificationPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export async function askNotificationPermission(): Promise<NotificationPermission | 'unsupported'> {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'default') {
    try { return await Notification.requestPermission(); } catch { return Notification.permission; }
  }
  return Notification.permission;
}

const userAway = () => document.hidden || !document.hasFocus();

/** Called for every session upsert with the previous version (if any). */
export function onSessionChange(prev: Session | undefined, next: Session) {
  const st = getState();
  const settings = st.app?.settings;
  if (!settings || !prev || prev.status === next.status) return;
  if (!isShown(next.id)) return; // its profile is hidden in Settings
  const focusedHere = st.focusedId === next.id && !userAway();
  if (focusedHere) return;
  const enteredNeeds = next.status === 'needs_input';
  const finished = prev.status === 'working' && next.status === 'idle';
  if (!enteredNeeds && !finished) return;
  const profile = profilesOf(st).find((p) => p.id === next.profileId);
  const title = `${profile?.name ?? 'Session'} — ${enteredNeeds ? 'needs your input' : 'finished'}`;
  const body = `${next.title}${next.statusReason ? ` · ${next.statusReason}` : ''}`;
  if (settings.sound) beep(enteredNeeds ? 'attention' : 'done');
  if (settings.desktopNotifications && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      const n = new Notification(title, { body, tag: `md-${next.id}`, silent: true });
      n.onclick = () => { window.focus(); focusSession(next.id); n.close(); };
    } catch { /* ignore */ }
  }
}

// ---------- title badge + favicon ----------
const baseTitle = 'manydeck';
let faviconBase: string | null = null;

function drawFavicon(count: number, urgent: boolean) {
  const link = document.getElementById('favicon') as HTMLLinkElement | null;
  if (!link) return;
  faviconBase ??= link.href;
  if (!count) { link.href = faviconBase; return; }
  const c = document.createElement('canvas');
  c.width = c.height = 32;
  const g = c.getContext('2d');
  if (!g) return;
  const rr = (x: number, y: number, w: number, h: number, r: number, f: string) => { g.fillStyle = f; g.beginPath(); g.roundRect(x, y, w, h, r); g.fill(); };
  rr(0, 0, 32, 32, 7, '#161a22');
  rr(5, 7, 14, 4, 2, '#7c8cff'); rr(5, 14, 14, 4, 2, '#54c58f'); rr(5, 21, 14, 4, 2, '#e8b64a');
  g.fillStyle = urgent ? '#ff4d4f' : '#54c58f';
  g.beginPath(); g.arc(23, 9, 8, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#fff'; g.font = 'bold 12px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(String(Math.min(count, 9)), 23, 10);
  link.href = c.toDataURL('image/png');
}

let lastBadge = '';
function updateBadge() {
  const { sessions } = getState();
  const needs = sessions.filter((s) => s.status === 'needs_input').length;
  const unread = sessions.filter((s) => s.unread && s.status === 'idle').length;
  const n = needs + unread;
  const key = `${n}:${needs > 0}`;
  if (key === lastBadge) return;
  lastBadge = key;
  document.title = n ? `(${n}) ${baseTitle}` : baseTitle;
  drawFavicon(n, needs > 0);
}

export function initNotify() {
  subscribe(updateBadge);
  updateBadge();
  // ask once, on first user gesture, if the user enabled desktop notifications
  const ask = () => {
    if (getState().app?.settings.desktopNotifications && notificationPermission() === 'default') void askNotificationPermission();
    window.removeEventListener('pointerdown', ask);
  };
  window.addEventListener('pointerdown', ask);
}

export const describeStatus = (s: Session) => `${STATUS_LABEL[s.status]}${s.statusReason ? ` — ${s.statusReason}` : ''}`;
