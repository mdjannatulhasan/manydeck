import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** Stable colour palette for profiles (hex). */
export const PALETTE = [
  '#e5484d', '#f76b15', '#f5b400', '#30a46c', '#12a594', '#0091ff',
  '#3e63dd', '#8e4ec6', '#d6409f', '#ab6400', '#00a2c7', '#6e56cf',
];

/** FNV-1a 32 bit. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function colorFor(id: string): string {
  return PALETTE[hashString(id) % PALETTE.length]!;
}

export function slugify(s: string): string {
  const slug = s
    .toLowerCase()
    .replace(/^\.+/, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'profile';
}

export function titleize(s: string): string {
  return s
    .replace(/^\.+/, '')
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function readTextIfExists(p: string, maxBytes = 2 * 1024 * 1024): Promise<string | undefined> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = await fs.readFile(p);
    let s = buf.toString('utf8');
    if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    return s;
  } catch {
    return undefined;
  }
}

/** Write via temp file + rename; keeps the mode of an existing target. */
export async function atomicWrite(file: string, data: string, mode?: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  let m = mode;
  if (m === undefined) {
    try {
      m = (await fs.stat(file)).mode & 0o7777;
    } catch {
      /* new file */
    }
  }
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  await fs.writeFile(tmp, data, m !== undefined ? { mode: m } : undefined);
  try {
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/** Copy `file` to `<file>.<label>-<ts>` (never overwriting); returns the backup path. */
export async function backupFile(file: string, label: string): Promise<string> {
  const base = `${file}.${label}-${Date.now()}`;
  let target = base;
  for (let n = 1; await pathExists(target); n++) target = `${base}-${n}`;
  await fs.copyFile(file, target);
  return target;
}

export async function hasBackup(file: string, label: string): Promise<boolean> {
  try {
    const names = await fs.readdir(path.dirname(file));
    const prefix = `${path.basename(file)}.${label}-`;
    return names.some((n) => n.startsWith(prefix));
  } catch {
    return false;
  }
}

export function detectEol(s: string): string {
  return s.includes('\r\n') ? '\r\n' : '\n';
}
