// Global shortcuts. All use Ctrl/Cmd + Shift so they never collide with readline / TUI keys that must reach the
// terminal (Ctrl+K kill-line, Alt+B/F word moves, Alt+A, ...). Everything else is passed through to xterm.
export type ShortcutAction = 'switcher' | 'search' | 'attention' | 'broadcast' | 'next' | 'prev';

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
export const MOD = isMac ? 'Cmd' : 'Ctrl';

export const HINT: Record<ShortcutAction, string> = {
  switcher: `${MOD}+Shift+K`,
  search: `${MOD}+Shift+F`,
  attention: `${MOD}+Shift+A`,
  broadcast: `${MOD}+Shift+B`,
  next: `${MOD}+Shift+↓`,
  prev: `${MOD}+Shift+↑`,
};

export function matchShortcut(e: KeyboardEvent): ShortcutAction | null {
  if (e.altKey) return null;
  const mod = e.ctrlKey || e.metaKey;
  if (isMac && e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === 'KeyK') return 'switcher'; // plain Cmd+K on macOS is also fine
  if (!mod || !e.shiftKey) return null;
  switch (e.code) {
    case 'KeyK': return 'switcher';
    case 'KeyF': return 'search';
    case 'KeyA': return 'attention';
    case 'KeyB': return 'broadcast';
    case 'ArrowDown': return 'next';
    case 'ArrowUp': return 'prev';
    default: return null;
  }
}
