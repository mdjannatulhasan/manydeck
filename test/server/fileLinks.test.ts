import { describe, expect, it } from 'vitest';
import { findPaths, pathsAt } from '../../web/src/fileLinks.js';

const paths = (t: string) => findPaths(t).map((p) => p.path);

describe('findPaths (clickable file paths in terminal output)', () => {
  it('finds absolute, home and Windows paths, including quoted ones with spaces', () => {
    expect(paths('/Users/hasan/.manydeck/uploads/cd9ba2/1796224626242-da958c/image.png  ')).toEqual(['/Users/hasan/.manydeck/uploads/cd9ba2/1796224626242-da958c/image.png']);
    expect(paths("open '/tmp/my app/My Report (v2).pdf' now")).toEqual(['/tmp/my app/My Report (v2).pdf']);
    expect(paths('see ~/code/app/main.ts.')).toEqual(['~/code/app/main.ts']);
    expect(paths('wrote C:\\Users\\me\\a.txt, done')).toEqual(['C:\\Users\\me\\a.txt']);
    expect(paths('Read(src/x) /a/b.ts:12 and (/c/d.md) /e/f.go:3:7')).toEqual(['src/x', '/a/b.ts', '/c/d.md', '/e/f.go']);
  });
  it('finds relative paths and file names (resolved in the session folder)', () => {
    expect(paths('⏺ Update(web/src/fileLinks.ts)')).toEqual(['web/src/fileLinks.ts']);
    expect(paths('  ⎿  Saved README.md and package.json, see ./docs/a.md:3')).toEqual(['README.md', 'package.json', './docs/a.md']);
    expect(findPaths('README.md')[0]!.relative).toBe(true);
    expect(findPaths('/a/b.md')[0]!.relative).toBe(false);
  });
  it('skips URLs, single-segment absolute paths, versions and the middle of words', () => {
    expect(paths('https://example.com/a/b.png')).toEqual([]);
    expect(paths('cd / && ls /tmp')).toEqual([]);
    expect(paths('version 1.2.3 and v2.0')).toEqual([]);
    expect(paths('email me@x.com')).toEqual([]);
  });
  it('reports where each path is in the line', () => {
    expect(findPaths("x '/a b/c' /d/e")).toEqual([
      { path: '/a b/c', index: 2, length: 8, relative: false },
      { path: '/d/e', index: 11, length: 4, relative: false },
    ]);
  });
});

describe('pathsAt (paths a program broke across rows)', () => {
  // a stand-in for xterm's buffer: only what pathsAt reads
  const term = (cols: number, rows: string[], wrapped: number[] = []) =>
    ({
      cols,
      buffer: { active: { length: rows.length, getLine: (i: number) => (i < rows.length ? { isWrapped: wrapped.includes(i), translateToString: (trim = true) => (trim ? rows[i]!.trimEnd() : rows[i]!.padEnd(cols)) } : undefined) } },
    }) as unknown as Parameters<typeof pathsAt>[0];
  const full = '/Users/hasan/.manydeck/uploads/500e68/1797491429208-b37e18/image.png';

  it('rejoins a path Claude broke at an older, narrower width (its classic screen keeps old rows as they were drawn)', () => {
    // drawn when the terminal was 69 wide; the terminal is 143 wide now
    const t = term(143, ['❯ old shwoing /Users/hasan/.manydeck/uploads/500e68/1797491429208-b3', '  7e18/image.png', '  ⎿  Queued · ctrl+x ctrl+s to send now']);
    expect(pathsAt(t, 20, 0)[0]?.path).toBe(full); // on "uploads"
    expect(pathsAt(t, 8, 1)[0]?.path).toBe(full); // on "image.png"
  });

  it('rejoins a cut path whose first part the terminal also wrapped over two rows', () => {
    // 20 columns: the terminal wrapped the first part (row 1 is a wrap of row 0), then the program cut the path
    const t = term(20, ['❯ /Users/hasan/.many', 'deck/uploads/x/imag', '  e.png'], [1]);
    expect(pathsAt(t, 3, 2)[0]?.path).toBe('/Users/hasan/.manydeck/uploads/x/image.png');
    expect(pathsAt(t, 5, 0)[0]?.path).toBe('/Users/hasan/.manydeck/uploads/x/image.png');
  });

  it('still offers the path as written when the next row is not a continuation', () => {
    const t = term(143, [`see ${full}`, '  ⎿  Queued · ctrl+x ctrl+s to send now']);
    expect(pathsAt(t, 10, 0).map((c) => c.path)).toContain(full);
  });
});
