import type { Profile, Session, SessionStatus } from '@shared/types';

export const STATUS_LABEL: Record<SessionStatus, string> = {
  starting: 'Starting',
  working: 'Working',
  needs_input: 'Needs input',
  idle: 'Idle',
  ended: 'Ended',
  error: 'Error',
};

/** sort weight for attention: lower = more urgent */
export const STATUS_RANK: Record<SessionStatus, number> = {
  needs_input: 0, error: 1, working: 2, starting: 3, idle: 4, ended: 5,
};

export function basename(p: string): string {
  const s = p.replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) || s : s || '/';
}

export function shortPath(p: string, home?: string): string {
  if (home && p.startsWith(home)) return '~' + p.slice(home.length);
  return p;
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 5) return 'now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.floor(h / 24)}d`;
}

export function fmtTime(ts?: number): string {
  if (!ts) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function profileOf(profiles: Profile[], s: Session | undefined): Profile | undefined {
  return s ? profiles.find((p) => p.id === s.profileId) : undefined;
}

/** hex (#rgb/#rrggbb) -> rgba string */
export function alpha(hex: string, a: number): string {
  let h = (hex || '#888888').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return `rgba(136,136,136,${a})`;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

export function toolLabel(t: string): string {
  return t === 'cursor-agent' ? 'Cursor' : t.charAt(0).toUpperCase() + t.slice(1);
}

/** "claude-opus-5-5" -> "opus-5-5"; other names unchanged */
export function shortModel(m: string): string {
  return m.replace(/^claude-/, '');
}

/** 295006 -> "295k", 1000000 -> "1M" */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

export function isLive(s: Session): boolean {
  return s.status !== 'ended';
}

/** Started outside manydeck and only seen through hooks: status and chat, no terminal, no input. */
export function isWatchOnly(s: Session): boolean {
  return s.origin === 'external';
}

export function fuzzy(q: string, text: string): boolean {
  q = q.toLowerCase().trim();
  if (!q) return true;
  text = text.toLowerCase();
  return q.split(/\s+/).every((w) => text.includes(w));
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
