import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';

// Paths in terminal output:
//  1. quoted absolute paths, which may hold spaces
//  2. bare absolute, ~/ and Windows drive paths
//  3. relative paths and file names with an extension (src/app.ts, README.md), resolved in the session's folder
// Bare ones stop at whitespace and brackets and do not end in sentence punctuation; `:line:col` is dropped.
const PATH =
  /'((?:~|\/|[A-Za-z]:\\)[^'\n]+)'|((?:~\/|\/|[A-Za-z]:\\)[^\s'"`<>|()[\]{}]*[^\s'"`<>|()[\]{}.,:;!?])|((?:\.{1,2}\/)?[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*\.[A-Za-z][A-Za-z0-9]{0,9}|(?:\.{1,2}\/)?[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)+\/?)(?::\d+(?::\d+)?)?/g;

export interface PathMatch { path: string; index: number; length: number; relative: boolean }

/** Candidate file paths in a line of text, with their start index and length in that text. */
export function findPaths(text: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of text.matchAll(PATH)) {
    const before = m.index! > 0 ? text[m.index! - 1]! : '';
    if (m[1]) {
      out.push({ path: m[1], index: m.index!, length: m[0].length, relative: false });
    } else if (m[2]) {
      const path = m[2].replace(/(?<=\.\w+):\d+(?::\d+)?$/, '');
      // a bare "/" or "/x" is far more often a command or a URL route than a file
      if (path.replace(/^~/, '').split(/[\\/]/).filter(Boolean).length < 2) continue;
      if (/[\w:.]/.test(before)) continue; // the tail of a URL or of a word
      out.push({ path, index: m.index!, length: m[0].length, relative: false });
    } else if (m[3]) {
      if (/[\w/:.@~\\-]/.test(before)) continue; // part of a URL, an absolute path or a longer word
      if (/^\d+(\.\d+)+$/.test(m[3])) continue; // a version number
      if (/^[^/]+@[^/]+\.\w+$/.test(m[3])) continue; // an email address
      out.push({ path: m[3], index: m.index!, length: m[0].length, relative: true });
    }
  }
  return out;
}

const fileUrl = (path: string, session?: string) =>
  `/api/file?path=${encodeURIComponent(path)}${session ? `&session=${encodeURIComponent(session)}` : ''}`;

const exists = new Map<string, Promise<boolean>>();
const known = new Map<string, boolean>(); // settled answers, so a click can open a tab synchronously
const key = (path: string, session?: string) => `${session ?? ''}\n${path}`;
export function fileExists(path: string, session?: string): Promise<boolean> {
  const k = key(path, session);
  let p = exists.get(k);
  if (!p) {
    p = fetch(fileUrl(path, session), { method: 'HEAD', credentials: 'same-origin' }).then((r) => r.ok, () => false);
    void p.then((ok) => known.set(k, ok));
    exists.set(k, p);
    setTimeout(() => { exists.delete(k); known.delete(k); }, 30000); // files come and go
  }
  return p;
}
const knownToExist = (path: string, session?: string) => known.get(key(path, session)) === true;

/**
 * Opens a path in a new tab. The tab is opened at once (a tab opened after waiting is blocked by popup blockers),
 * then sent to a signed link from the server: the new tab may not get the login cookie (Brave and others drop
 * SameSite=Strict cookies there), so the link carries its own permission. `path` may still be being resolved.
 */
export function openFile(path: string | Promise<string | undefined>, session?: string) {
  const tab = window.open('about:blank', '_blank');
  if (!tab) return;
  tab.opener = null;
  void Promise.resolve(path)
    .then(async (p) => {
      if (!p) { tab.close(); return; }
      const res = await fetch('/api/file-link', {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: p, session }),
      });
      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !data.url) throw new Error(data.error || `HTTP ${res.status}`);
      tab.location.replace(data.url);
    })
    .catch((e: Error) => {
      tab.document.title = 'manydeck';
      tab.document.body.textContent = `Could not open the file: ${e.message}`;
    });
}

const rowText = (term: Terminal, row: number, trimRight = true) => term.buffer.active.getLine(row)?.translateToString(trimRight) ?? '';

/** The logical line (rows joined where the terminal wrapped them) that holds buffer row `row` (0-based). */
function logicalLine(term: Terminal, row: number): { first: number; text: string } {
  const buf = term.buffer.active;
  let first = row;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  let last = row;
  while (buf.getLine(last + 1)?.isWrapped) last++;
  let text = '';
  for (let r = first; r <= last; r++) text += rowText(term, r, r === last);
  return { first, text };
}

/**
 * A row that may go on in the next one: it ends in text, not blank cells. Not only rows filled to the right edge:
 * Claude Code's classic screen leaves rows as they were drawn, so after the terminal grows a path it cut at the old,
 * narrower width ends mid-row. A joined candidate only wins when the server finds that file.
 */
const fullRow = (term: Terminal, row: number) => /\S$/.test(rowText(term, row));

/**
 * Candidate paths under a cell (0-based column, 0-based buffer row), longest first. Besides the text the terminal
 * wrapped, programs like Claude Code break long lines themselves: a path cut at the right edge is joined with the
 * start of the next row (or the end of the previous one) to form a further candidate.
 */
export function pathsAt(term: Terminal, col: number, row: number): PathMatch[] {
  const out: PathMatch[] = [];
  const add = (text: string, at: number) => {
    const hit = findPaths(text).find((c) => c.index <= at && at < c.index + c.length);
    if (hit && !out.some((o) => o.path === hit.path)) out.push(hit);
  };
  // whole logical lines on both sides of a cut, so a long path the terminal also wrapped is rejoined in full
  const buf = term.buffer.active;
  const { first, text } = logicalLine(term, row);
  const at = (row - first) * term.cols + col;
  add(text, at);
  let last = row;
  while (buf.getLine(last + 1)?.isWrapped) last++;
  if (fullRow(term, last) && last + 1 < buf.length) add(text + logicalLine(term, last + 1).text.trimStart(), at);
  if (first > 0 && fullRow(term, first - 1)) {
    const prev = logicalLine(term, first - 1).text;
    const lead = text.length - text.trimStart().length;
    if (at >= lead) add(prev + text.trimStart(), prev.length + at - lead);
  }
  // a path rejoined across rows beats its cut-off half
  return out.sort((a, b) => b.path.length - a.path.length);
}

/**
 * What a click on a cell should open: the first candidate known to exist; otherwise, after asking the server, the
 * first that exists; otherwise an absolute path anyway (the server then shows its nearest existing folder).
 * Undefined when there is nothing path-like under the cell, so the click goes on to the program.
 */
export function clickTarget(term: Terminal, col: number, row: number, session?: string):
  | { now: string }
  | { later: Promise<string | undefined> }
  | undefined {
  const cands = pathsAt(term, col, row);
  if (!cands.length) return undefined;
  const sure = cands.find((c) => knownToExist(c.path, session));
  if (sure) return { now: sure.path };
  // a relative word that was checked and is not a file is just a word: leave the click to the program
  if (cands.every((c) => c.relative && known.get(key(c.path, session)) === false)) return undefined;
  return {
    later: Promise.all(cands.map((c) => fileExists(c.path, session))).then(
      (ok) => cands.find((_, i) => ok[i])?.path ?? cands.find((c) => !c.relative)?.path,
    ),
  };
}

/** For the hover cursor: whether a click here would open something. Starts the existence checks. */
export function hoverTarget(term: Terminal, col: number, row: number, session?: string): boolean {
  const cands = pathsAt(term, col, row);
  for (const c of cands) void fileExists(c.path, session);
  return cands.some((c) => !c.relative || knownToExist(c.path, session));
}

/** Underlines existing file paths (for programs that leave the mouse to the terminal); a click opens the file. */
export function fileLinkProvider(term: Terminal, session?: string): ILinkProvider {
  return {
    provideLinks(lineNumber, callback) {
      const cols = term.cols;
      const { first, text } = logicalLine(term, lineNumber - 1);
      const here = findPaths(text).filter((c) => {
        const top = first + Math.floor(c.index / cols);
        const bottom = first + Math.floor((c.index + c.length - 1) / cols);
        return top <= lineNumber - 1 && lineNumber - 1 <= bottom;
      });
      if (!here.length) return callback(undefined);
      void Promise.all(here.map((c) => fileExists(c.path, session))).then((ok) => {
        const links: ILink[] = here.filter((_, i) => ok[i]).map((c) => {
          const end = c.index + c.length - 1;
          return {
            text: c.path,
            range: {
              start: { x: (c.index % cols) + 1, y: first + Math.floor(c.index / cols) + 1 },
              end: { x: (end % cols) + 1, y: first + Math.floor(end / cols) + 1 },
            },
            activate: () => openFile(c.path, session),
          };
        });
        callback(links.length ? links : undefined);
      });
    },
  };
}
