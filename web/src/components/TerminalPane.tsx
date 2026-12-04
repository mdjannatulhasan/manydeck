import { useEffect, useRef, useState } from 'react';
import { Terminal, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { SearchAddon } from '@xterm/addon-search';
import '@xterm/xterm/css/xterm.css';
import type { Profile, Session } from '@shared/types';
import { registerTerm, unregisterTerm } from '../termbus';
import { clickTarget, fileLinkProvider, hoverTarget, openFile } from '../fileLinks';
import { wsAttach, wsBackground, wsDetach, wsInput, wsResize } from '../ws';
import { FONT_DEFAULT, FONT_MAX, FONT_MIN, setFontSize, setState, toast, useStore } from '../store';
import { api, droppedFrom, droppedPaths, isFileDrag } from '../api';
import { Icon } from './common';
import { matchShortcut } from '../shortcuts';
import { attachTouchScroll } from '../touchScroll';

const DARK: ITheme = {
  background: '#0e1116', foreground: '#d6dae1', cursor: '#d6dae1', cursorAccent: '#0e1116', selectionBackground: '#3b4a7a99',
  black: '#1b1f27', red: '#ff6b6b', green: '#54c58f', yellow: '#e8b64a', blue: '#7c9cff', magenta: '#c792ea', cyan: '#56d4dd', white: '#d6dae1',
  brightBlack: '#5c6370', brightRed: '#ff8787', brightGreen: '#7ddba8', brightYellow: '#f2cc6e', brightBlue: '#9db4ff', brightMagenta: '#dbb0f5', brightCyan: '#82e3ea', brightWhite: '#ffffff',
};
const LIGHT: ITheme = {
  background: '#fbfbfc', foreground: '#2b2f36', cursor: '#2b2f36', cursorAccent: '#fbfbfc', selectionBackground: '#b4c5ff88',
  black: '#2b2f36', red: '#c83c3c', green: '#1d8a56', yellow: '#a8740a', blue: '#2f55d4', magenta: '#8b46c4', cyan: '#117f8a', white: '#9aa1ad',
  brightBlack: '#6b7280', brightRed: '#e05252', brightGreen: '#29a569', brightYellow: '#c58a14', brightBlue: '#4a6ff0', brightMagenta: '#a15fdb', brightCyan: '#1a98a5', brightWhite: '#d9dce2',
};

interface Props {
  session: Session;
  profile?: Profile;
  visible: boolean;
  /** take keyboard focus when shown (in a grid several terminals are visible, only the focused session's takes it) */
  active?: boolean;
}

export function TerminalPane({ session, profile, visible, active = visible }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const theme = useStore((s) => s.theme);
  const fontSize = useStore((s) => s.fontSizes[session.id]) ?? FONT_DEFAULT;
  const fontRef = useRef(fontSize);
  fontRef.current = fontSize;
  const [find, setFind] = useState(false);
  const [q, setQ] = useState('');
  const id = session.id;
  const ended = session.status === 'ended';
  const wasEnded = useRef(ended);

  // When the process ends while this terminal is open, tmux's client wipes the screen ("[exited]"). Re-attach so the
  // server replays the session log instead and the final output stays readable. A resumed session (same id) is
  // re-attached to its new program the same way.
  useEffect(() => {
    if (ended !== wasEnded.current) wsAttach(id, visibleRef.current ? term.current?.cols || 100 : 0, visibleRef.current ? term.current?.rows || 30 : 0);
    wasEnded.current = ended;
  }, [ended, id]);

  useEffect(() => {
    const el = host.current!;
    const t = new Terminal({
      cursorBlink: true,
      fontSize: fontRef.current,
      lineHeight: 1.15,
      fontFamily: 'ui-monospace, "JetBrains Mono", "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace',
      scrollback: 8000,
      allowProposedApi: true,
      theme: document.documentElement.dataset.theme === 'light' ? LIGHT : DARK,
      macOptionIsMeta: true,
    });
    const f = new FitAddon();
    const s = new SearchAddon();
    t.loadAddon(f);
    t.loadAddon(s);
    t.loadAddon(new WebLinksAddon());
    const fileLinks = t.registerLinkProvider(fileLinkProvider(t, id));
    // Programs like Claude Code and Codex turn on mouse tracking, and then xterm sends every click to the program and
    // never activates links. So clicks on a file path are caught here first (capture phase) and open the file; every
    // other click still reaches the program.
    const cellAt = (ev: MouseEvent) => {
      const screen = el.querySelector('.xterm-screen');
      if (!screen || !t.cols || !t.rows) return undefined;
      const r = screen.getBoundingClientRect();
      const col = Math.floor(((ev.clientX - r.left) / r.width) * t.cols);
      const row = Math.floor(((ev.clientY - r.top) / r.height) * t.rows);
      if (col < 0 || row < 0 || col >= t.cols || row >= t.rows) return undefined;
      return { col, row: row + t.buffer.active.viewportY };
    };
    let swallowUp = false;
    const onMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      const c = cellAt(ev);
      const target = c && clickTarget(t, c.col, c.row, id);
      if (!target) return;
      ev.preventDefault();
      ev.stopPropagation();
      swallowUp = true;
      openFile('now' in target ? target.now : target.later, id);
    };
    const onMouseUp = (ev: MouseEvent) => {
      if (!swallowUp) return;
      swallowUp = false;
      ev.preventDefault();
      ev.stopPropagation();
    };
    const onHover = (ev: MouseEvent) => {
      const c = cellAt(ev);
      el.classList.toggle('on-file-link', !!c && hoverTarget(t, c.col, c.row, id));
    };
    el.addEventListener('mousedown', onMouseDown, true);
    el.addEventListener('mouseup', onMouseUp, true);
    el.addEventListener('mousemove', onHover, true);
    t.open(el);
    const detachTouch = attachTouchScroll(el, t);
    term.current = t; fit.current = f; search.current = s;
    t.attachCustomKeyEventHandler((e) => matchShortcut(e) === null);

    // Dropped or pasted files: the browser cannot hand a file to a terminal program, so files are uploaded and their
    // paths typed in (Claude Code and Codex attach images given a path). A drag from an editor's file tree carries
    // the real path, typed as is. Text pastes go to xterm as usual.
    const onFiles = (ev: ClipboardEvent | DragEvent) => {
      el.classList.remove('drag-over');
      const d = droppedFrom('clipboardData' in ev ? ev.clipboardData : ev.dataTransfer);
      if (!d) return;
      ev.preventDefault();
      ev.stopPropagation();
      droppedPaths(id, d)
        .then((text) => { if (text) return api.sendInput(id, { text, submit: false }); })
        .then(() => t.focus())
        .catch((e: Error) => toast(`Could not add the file: ${e.message}`, 'error'));
    };
    const onDragOver = (ev: DragEvent) => {
      if (!isFileDrag(ev)) return;
      ev.preventDefault();
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
      el.classList.add('drag-over');
    };
    const onDragLeave = (ev: DragEvent) => { if (!(ev.relatedTarget instanceof Node && el.contains(ev.relatedTarget))) el.classList.remove('drag-over'); };
    el.addEventListener('paste', onFiles, true);
    el.addEventListener('drop', onFiles, true);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragleave', onDragLeave);

    try { f.fit(); } catch { /* hidden */ }
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    t.onResize(({ cols, rows }) => {
      if (!visibleRef.current) return; // following the session's size, not setting it
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => wsResize(id, cols, rows), 120);
    });
    t.onData((d) => wsInput(id, d));
    // A terminal not on screen still receives the program's output, so it must have the session's size for that
    // output to land where the program meant it (a terminal on screen sets that size itself).
    const follow = (cols?: number, rows?: number) => {
      if (!visibleRef.current && cols && rows && (cols !== t.cols || rows !== t.rows)) t.resize(cols, rows);
    };
    registerTerm(id, {
      write: (d) => t.write(d),
      reset: (d, cols, rows) => { follow(cols, rows); t.reset(); t.write(d); },
      size: follow,
    });
    // only a terminal on screen has a real size; a hidden one attaches without one so the session keeps its size
    if (visibleRef.current) wsAttach(id, t.cols || 100, t.rows || 30);
    else wsAttach(id, 0, 0);

    const ro = new ResizeObserver(() => {
      if (el.clientWidth > 20 && el.clientHeight > 20 && visibleRef.current) { try { f.fit(); } catch { /* ignore */ } }
    });
    ro.observe(el);

    const onUp = (ev: MouseEvent) => {
      setTimeout(() => {
        const text = t.getSelection();
        if (text && text.trim()) setState({ forward: { text, x: ev.clientX, y: ev.clientY, fromId: id } });
      }, 0);
    };
    el.addEventListener('mouseup', onUp);

    return () => {
      el.removeEventListener('mouseup', onUp);
      el.removeEventListener('paste', onFiles, true);
      el.removeEventListener('drop', onFiles, true);
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('dragleave', onDragLeave);
      ro.disconnect();
      clearTimeout(resizeTimer);
      fileLinks.dispose();
      el.removeEventListener('mousedown', onMouseDown, true);
      el.removeEventListener('mouseup', onMouseUp, true);
      el.removeEventListener('mousemove', onHover, true);
      detachTouch();
      wsDetach(id);
      unregisterTerm(id);
      t.dispose();
    };
  }, [id]);

  useEffect(() => {
    if (term.current) term.current.options.theme = theme === 'light' ? LIGHT : DARK;
  }, [theme]);

  useEffect(() => {
    const t = term.current;
    if (!t || t.options.fontSize === fontSize) return;
    t.options.fontSize = fontSize;
    if (!visibleRef.current) return;
    try { fit.current?.fit(); } catch { /* ignore */ }
    wsResize(id, t.cols, t.rows);
  }, [fontSize, id]);

  useEffect(() => {
    if (!visible) { wsBackground(id); return; }
    const raf = requestAnimationFrame(() => {
      try { fit.current?.fit(); } catch { /* ignore */ }
      if (term.current) wsResize(id, term.current.cols, term.current.rows);
      if (!find && active) term.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, active, id]); // eslint-disable-line react-hooks/exhaustive-deps

  const doFind = (dir: 'next' | 'prev', text = q) => {
    if (!text) return;
    const opts = { caseSensitive: false, incremental: false };
    if (dir === 'next') search.current?.findNext(text, opts); else search.current?.findPrevious(text, opts);
  };

  return (
    <div className="term-wrap" style={{ display: visible ? 'flex' : 'none' }}>
      <div className="term-host" ref={host} aria-label={`Terminal for ${session.title}`} />
      <div className="term-tools">
        <button className="icon-btn" aria-label="Smaller text" title="Smaller text" disabled={fontSize <= FONT_MIN} onClick={() => setFontSize(id, fontSize - 1)}>
          <span className="font-step small-a">A</span>
        </button>
        <button className="font-size" aria-label={`Text size ${fontSize}, reset`} title="Text size (click to reset)" onClick={() => setFontSize(id, FONT_DEFAULT)}>{fontSize}</button>
        <button className="icon-btn" aria-label="Larger text" title="Larger text" disabled={fontSize >= FONT_MAX} onClick={() => setFontSize(id, fontSize + 1)}>
          <span className="font-step">A</span>
        </button>
        <button className="icon-btn" aria-label="Find in terminal" title="Find in terminal" onClick={() => setFind((v) => !v)}>
          <Icon name="search" size={14} />
        </button>
      </div>
      {find && (
        <div className="term-find" role="search">
          <input
            autoFocus
            value={q}
            placeholder={`Find in ${profile?.name ?? 'terminal'}…`}
            aria-label="Find in terminal"
            onChange={(e) => { setQ(e.target.value); doFind('next', e.target.value); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') doFind(e.shiftKey ? 'prev' : 'next');
              if (e.key === 'Escape') { setFind(false); search.current?.clearDecorations(); term.current?.focus(); }
            }}
          />
          <button className="icon-btn" aria-label="Previous match" onClick={() => doFind('prev')}><Icon name="up" size={14} /></button>
          <button className="icon-btn" aria-label="Next match" onClick={() => doFind('next')}><Icon name="chevron" size={14} /></button>
          <button className="icon-btn" aria-label="Close find" onClick={() => { setFind(false); search.current?.clearDecorations(); }}><Icon name="x" size={14} /></button>
        </div>
      )}
    </div>
  );
}
