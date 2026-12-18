import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Profile, Session, SessionStatus } from '@shared/types';
import { STATUS_LABEL, alpha } from '../util';

export function StatusDot({ status, size = 14 }: { status: SessionStatus; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true as const, className: `sdot sdot-${status}` };
  switch (status) {
    case 'needs_input':
      return (
        <svg {...common}>
          <circle className="pulse-ring" cx="8" cy="8" r="7" />
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path d="M8 4.2v4.6" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="8" cy="11.4" r="1" fill="#fff" />
        </svg>
      );
    case 'working':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
          <path className="spin" d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );
    case 'idle':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path d="M4.8 8.3l2.2 2.2 4.3-4.6" fill="none" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'ended':
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <rect x="5.6" y="5.6" width="4.8" height="4.8" rx="0.8" fill="currentColor" />
        </svg>
      );
    case 'error':
      return (
        <svg {...common}>
          <path d="M8 1.5L15 14H1z" fill="currentColor" strokeLinejoin="round" stroke="currentColor" strokeWidth="1.4" />
          <path d="M8 6v3.6" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
          <circle cx="8" cy="11.6" r=".9" fill="#fff" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="2.5 2.5" className="spin-slow" />
        </svg>
      );
  }
}

export function StatusBadge({ session }: { session: Pick<Session, 'status' | 'statusReason'> }) {
  return (
    <span className={`status-badge st-${session.status}`}>
      <StatusDot status={session.status} size={13} />
      <span>{STATUS_LABEL[session.status]}</span>
    </span>
  );
}

export function ProfileChip({ profile, small }: { profile?: Profile; small?: boolean }) {
  const c = profile?.color ?? '#888';
  return (
    <span className={`pchip${small ? ' small' : ''}`} style={{ background: alpha(c, 0.16), borderColor: alpha(c, 0.5), color: 'var(--fg)' }}>
      <i style={{ background: c }} />
      {profile?.name ?? 'Unknown profile'}
    </span>
  );
}

let tickers = new Set<() => void>();
let tickTimer: ReturnType<typeof setInterval> | undefined;
export function useNow(): number {
  const [n, setN] = useState(Date.now());
  useEffect(() => {
    const f = () => setN(Date.now());
    tickers.add(f);
    if (!tickTimer) tickTimer = setInterval(() => tickers.forEach((t) => t()), 1000);
    return () => {
      tickers.delete(f);
      if (!tickers.size && tickTimer) { clearInterval(tickTimer); tickTimer = undefined; }
    };
  }, []);
  return n;
}

export function Modal({ title, onClose, children, wide, footer, labelledBy }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode; labelledBy?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>('[data-autofocus]') ?? ref.current?.querySelector<HTMLElement>('input,textarea,select,button');
    first?.focus();
    return () => prev?.focus?.();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      if (e.key === 'Tab' && ref.current) {
        const f = [...ref.current.querySelectorAll<HTMLElement>('button,input,textarea,select,[tabindex]:not([tabindex="-1"]),a[href]')].filter((x) => !x.hasAttribute('disabled') && x.offsetParent !== null);
        if (!f.length) return;
        const i = f.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
        else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="scrim modal-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} className={`modal${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={labelledBy ?? 'modal-title'}>
        <div className="modal-head">
          <h2 id={labelledBy ?? 'modal-title'}>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close dialog"><Icon name="x" /></button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

const PATHS: Record<string, ReactNode> = {
  x: <path d="M4 4l8 8M12 4l-8 8" />,
  plus: <path d="M8 3v10M3 8h10" />,
  search: <><circle cx="7" cy="7" r="4.2" /><path d="M10.2 10.2L14 14" /></>,
  gear: <><path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" /><circle cx="10.5" cy="4.5" r="1.6" /><circle cx="5.5" cy="11.5" r="1.6" /></>,
  sun: <><circle cx="8" cy="8" r="3" /><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1" /></>,
  moon: <path d="M13 9.5A5.5 5.5 0 0 1 6.5 3 5.5 5.5 0 1 0 13 9.5z" />,
  menu: <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />,
  send: <path d="M2 8l12-5-4.5 11-2-4.5z" />,
  chevron: <path d="M4 6l4 4 4-4" />,
  chevronr: <path d="M6 4l4 4-4 4" />,
  broadcast: <><circle cx="8" cy="8" r="1.6" /><path d="M4.8 4.8a4.5 4.5 0 0 0 0 6.4M11.2 4.8a4.5 4.5 0 0 1 0 6.4M2.6 2.6a7.5 7.5 0 0 0 0 10.8M13.4 2.6a7.5 7.5 0 0 1 0 10.8" /></>,
  folder: <path d="M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.6h5c.6 0 1 .4 1 1v5.4c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z" />,
  branch: <><circle cx="5" cy="3.5" r="1.5" /><circle cx="5" cy="12.5" r="1.5" /><circle cx="11" cy="5.5" r="1.5" /><path d="M5 5v6M11 7c0 2.5-6 1.5-6 4" /></>,
  clip: <path d="M13 7.5l-5.2 5.2a3.2 3.2 0 0 1-4.5-4.5l5.6-5.6a2.1 2.1 0 0 1 3 3L6.3 11.2a1 1 0 0 1-1.5-1.5L10 4.5" />,
  trash: <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" />,
  edit: <path d="M2.5 13.5l.7-3L11 2.7l2.3 2.3L5.5 12.8z" />,
  refresh: <path d="M13 4v3.5H9.5M3 12V8.5h3.5M12.4 7.5A5 5 0 0 0 4 5.6M3.6 8.5A5 5 0 0 0 12 10.4" />,
  copy: <><rect x="5" y="5" width="8" height="8" rx="1.5" /><path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" /></>,
  up: <path d="M4 10l4-4 4 4" />,
  grid: <><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" /><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" /><rect x="9" y="9" width="4.5" height="4.5" rx="1" /></>,
};
export function Icon({ name, size = 16 }: { name: keyof typeof PATHS | string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

export function Toasts({ toasts }: { toasts: { id: number; kind: string; text: string }[] }) {
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.slice(-3).map((t) => <div key={t.id} className={`toast ${t.kind}`}>{t.text}</div>)}
    </div>
  );
}

export function ConfirmModal({ title, children, confirmLabel, danger, onConfirm, onCancel }: { title: string; children: ReactNode; confirmLabel: string; danger?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className={`btn ${danger ? 'danger' : 'primary'}`} data-autofocus onClick={onConfirm}>{confirmLabel}</button>
        </>
      }
    >
      {children}
    </Modal>
  );
}
