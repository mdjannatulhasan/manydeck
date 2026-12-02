import { describe, expect, it } from 'vitest';
import { findPaths } from '../../web/src/fileLinks.js';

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
