import type { ILink, ILinkProvider, Terminal } from '@xterm/xterm';

// Absolute paths in terminal output: quoted ones may hold spaces; bare ones stop at whitespace and brackets, and do
// not end in sentence punctuation. ~/ paths and Windows drive paths count too.
const PATH = /'((?:~|\/|[A-Za-z]:\\)[^'\n]+)'|((?:~\/|\/|[A-Za-z]:\\)[^\s'"`<>|()[\]{}]*[^\s'"`<>|()[\]{}.,:;!?])/g;

/** Candidate file paths in a line of text, with their start index and length in that text. */
export function findPaths(text: string): { path: string; index: number; length: number }[] {
  const out: { path: string; index: number; length: number }[] = [];
  for (const m of text.matchAll(PATH)) {
    // file.ts:12 or file.ts:12:5 (agent output) opens file.ts
    const path = m[1] ?? m[2]!.replace(/(?<=\.\w+):\d+(?::\d+)?$/, '');
    // a bare "/" or "/x" is far more often a command or a URL route than a file
    if (path.replace(/^~/, '').split(/[\\/]/).filter(Boolean).length < 2) continue;
    if (m[2] && m.index! > 0 && /[\w:.]/.test(text[m.index! - 1]!)) continue; // the tail of a URL or of a word
    out.push({ path, index: m.index!, length: m[0].length });
  }
  return out;
}

const exists = new Map<string, Promise<boolean>>();
const known = new Map<string, boolean>(); // settled answers, so a click can open a tab synchronously
export function fileExists(path: string): Promise<boolean> {
  let p = exists.get(path);
  if (!p) {
    p = fetch(`/api/file?path=${encodeURIComponent(path)}`, { method: 'HEAD', credentials: 'same-origin' }).then((r) => r.ok, () => false);
    p.then((ok) => known.set(path, ok));
    exists.set(path, p);
    setTimeout(() => { exists.delete(path); known.delete(path); }, 30000); // files come and go
  }
  return p;
}
export const knownToExist = (path: string) => known.get(path) === true;

export function openFile(path: string) {
  window.open(`/api/file?path=${encodeURIComponent(path)}`, '_blank', 'noopener');
}

/** The logical line (rows joined where the terminal wrapped them) that holds buffer row `row` (0-based). */
function logicalLine(term: Terminal, row: number): { first: number; text: string } {
  const buf = term.buffer.active;
  let first = row;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  let last = row;
  while (buf.getLine(last + 1)?.isWrapped) last++;
  let text = '';
  for (let r = first; r <= last; r++) text += buf.getLine(r)?.translateToString(r === last) ?? '';
  return { first, text };
}

/** The candidate file path under a cell (0-based column, 0-based buffer row), if any. */
export function pathAt(term: Terminal, col: number, row: number): string | undefined {
  const { first, text } = logicalLine(term, row);
  const at = (row - first) * term.cols + col;
  return findPaths(text).find((c) => c.index <= at && at < c.index + c.length)?.path;
}

/** Makes existing file paths in the terminal clickable; a click opens the file in a new browser tab. */
export function fileLinkProvider(term: Terminal): ILinkProvider {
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
      void Promise.all(here.map((c) => fileExists(c.path))).then((ok) => {
        const links: ILink[] = here.filter((_, i) => ok[i]).map((c) => {
          const end = c.index + c.length - 1;
          return {
            text: c.path,
            range: {
              start: { x: (c.index % cols) + 1, y: first + Math.floor(c.index / cols) + 1 },
              end: { x: (end % cols) + 1, y: first + Math.floor(end / cols) + 1 },
            },
            activate: () => openFile(c.path),
          };
        });
        callback(links.length ? links : undefined);
      });
    },
  };
}
