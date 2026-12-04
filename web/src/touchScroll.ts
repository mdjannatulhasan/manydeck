import type { Terminal } from '@xterm/xterm';

/**
 * Touch scrolling through a terminal's history on phones and tablets. xterm.js moves its viewport itself on touch
 * (no fling after the finger lifts), and does nothing at all once the program turns on mouse tracking, as Claude Code
 * does. Here the history follows the finger and keeps coasting after a flick, in every mouse mode. Full-screen
 * programs (alternate screen: no history to scroll) are left alone. Returns a function that removes the handlers.
 */
export function attachTouchScroll(el: HTMLElement, t: Terminal): () => void {
  const SLOP = 6; // px a finger may move and still count as a tap
  const FRICTION = 0.997; // velocity kept per ms of coasting
  let startY = 0;
  let lastY = 0;
  let lastT = 0;
  let v = 0; // px per ms, positive = towards newer output
  let dragging = false;
  let raf = 0;

  const viewport = () => el.querySelector<HTMLElement>('.xterm-viewport');
  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
  };
  const onStart = (e: TouchEvent) => {
    stop(); // a touch catches a coasting scroll, like native scrolling
    dragging = false;
    if (e.touches.length !== 1) return;
    startY = lastY = e.touches[0]!.clientY;
    lastT = e.timeStamp;
    v = 0;
  };
  const onMove = (e: TouchEvent) => {
    const vp = viewport();
    if (!vp || e.touches.length !== 1 || t.buffer.active.type !== 'normal') return;
    const y = e.touches[0]!.clientY;
    if (!dragging && Math.abs(y - startY) < SLOP) return;
    dragging = true;
    e.preventDefault(); // no page scroll, no pull-to-refresh
    e.stopPropagation(); // xterm's own touch handler would scroll a second time
    const dy = lastY - y;
    const dt = Math.max(1, e.timeStamp - lastT);
    vp.scrollTop += dy;
    v = 0.8 * (dy / dt) + 0.2 * v;
    lastY = y;
    lastT = e.timeStamp;
  };
  const onEnd = (e: TouchEvent) => {
    if (!dragging) return;
    dragging = false;
    if (e.timeStamp - lastT > 80) return; // the finger rested before lifting: no fling
    let prev = performance.now();
    const coast = (now: number) => {
      const vp = viewport();
      if (!vp || Math.abs(v) < 0.02) return stop();
      const dt = now - prev;
      prev = now;
      const before = vp.scrollTop;
      vp.scrollTop += v * dt;
      if (vp.scrollTop === before) return stop(); // reached the top or the bottom
      v *= Math.pow(FRICTION, dt);
      raf = requestAnimationFrame(coast);
    };
    raf = requestAnimationFrame(coast);
  };

  el.addEventListener('touchstart', onStart, { capture: true, passive: true });
  el.addEventListener('touchmove', onMove, { capture: true, passive: false });
  el.addEventListener('touchend', onEnd, { capture: true, passive: true });
  el.addEventListener('touchcancel', onEnd, { capture: true, passive: true });
  return () => {
    stop();
    el.removeEventListener('touchstart', onStart, { capture: true });
    el.removeEventListener('touchmove', onMove, { capture: true });
    el.removeEventListener('touchend', onEnd, { capture: true });
    el.removeEventListener('touchcancel', onEnd, { capture: true });
  };
}
