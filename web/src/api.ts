import type {
  AppState, BroadcastRequest, ChatMessage, CreateSessionRequest, FsListing, HistoryEntry, Profile,
  SearchHit, SendInputRequest, Session, Settings, Template,
} from '@shared/types';
import type { DragEvent as ReactDragEvent } from 'react';
import { toast } from './store';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch('/api' + path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = undefined;
  try { data = text ? JSON.parse(text) : undefined; } catch { /* non-json */ }
  if (!res.ok) {
    const msg = (data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : '') || res.statusText || `HTTP ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  state: () => req<AppState>('GET', '/state'),
  rescan: () => req<Profile[]>('POST', '/profiles/rescan'),
  createProfile: (p: Partial<Profile>) => req<Profile>('POST', '/profiles', p),
  patchProfile: (id: string, p: Partial<Profile>) => req<Profile>('PATCH', `/profiles/${enc(id)}`, p),
  deleteProfile: (id: string) => req<unknown>('DELETE', `/profiles/${enc(id)}`),
  installHooks: (id: string) => req<unknown>('POST', `/profiles/${enc(id)}/hooks`),
  uninstallHooks: (id: string) => req<unknown>('DELETE', `/profiles/${enc(id)}/hooks`),
  history: (id: string) => req<HistoryEntry[]>('GET', `/profiles/${enc(id)}/history`),
  createSessions: (r: CreateSessionRequest) => req<Session[]>('POST', '/sessions', r),
  resumeSession: (id: string) => req<Session>('POST', `/sessions/${enc(id)}/resume`),
  renameSession: (id: string, title: string) => req<Session>('PATCH', `/sessions/${enc(id)}`, { title }),
  killSession: (id: string, forget = false) => req<unknown>('DELETE', `/sessions/${enc(id)}${forget ? '?forget=1' : ''}`),
  sendInput: (id: string, r: SendInputRequest) => req<unknown>('POST', `/sessions/${enc(id)}/input`, r),
  uploadFile: async (id: string, file: File): Promise<string> => {
    const res = await fetch(`/api/sessions/${enc(id)}/file?name=${enc(file.name)}`, {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file,
    });
    const data = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
    if (!res.ok || !data.path) throw new ApiError(res.status, data.error || res.statusText || `HTTP ${res.status}`);
    return data.path;
  },
  /** One file of a dropped folder: `rel` is its path inside the folder (folder name first); returns the folder's copy. */
  uploadFolderFile: async (id: string, drop: string, rel: string, file: File): Promise<string> => {
    const res = await fetch(`/api/sessions/${enc(id)}/file?drop=${enc(drop)}&rel=${enc(rel)}`, {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': file.type || 'application/octet-stream' }, body: file,
    });
    const data = (await res.json().catch(() => ({}))) as { root?: string; error?: string };
    if (!res.ok || !data.root) throw new ApiError(res.status, data.error || res.statusText || `HTTP ${res.status}`);
    return data.root;
  },
  broadcast: (r: BroadcastRequest) => req<{ sent: string[]; failed: string[] }>('POST', '/broadcast', r),
  chat: (id: string, after = 0) => req<{ messages: ChatMessage[]; nextLine: number }>('GET', `/sessions/${enc(id)}/chat?after=${after}`),
  log: (id: string, tail = 500) => req<{ lines: string[]; startLine: number }>('GET', `/sessions/${enc(id)}/log?tail=${tail}`),
  search: (q: string) => req<SearchHit[]>('GET', `/search?q=${enc(q)}`),
  fs: (path?: string) => req<FsListing>('GET', `/fs${path ? `?path=${enc(path)}` : ''}`),
  mkdir: (path: string) => req<unknown>('POST', '/fs/mkdir', { path }),
  createTemplate: (t: Omit<Template, 'id'>) => req<Template>('POST', '/templates', t),
  patchTemplate: (id: string, t: Partial<Template>) => req<Template>('PATCH', `/templates/${enc(id)}`, t),
  deleteTemplate: (id: string) => req<unknown>('DELETE', `/templates/${enc(id)}`),
  patchSettings: (s: Partial<Settings>) => req<Settings>('PATCH', '/settings', s),
  installShellWrap: () => req<unknown>('POST', '/shell-wrap'),
  uninstallShellWrap: () => req<unknown>('DELETE', '/shell-wrap'),
};

/** What a drop or paste carries: real paths (from an editor's file tree) or files to upload. */
export interface Dropped { paths: string[]; files: File[]; folders: FileSystemDirectoryEntry[] }

/**
 * Reads a drop or paste synchronously (the data is gone after the event). Undefined when it carries no files, so plain
 * text keeps its normal handling.
 */
export function droppedFrom(data: DataTransfer | null): Dropped | undefined {
  if (!data) return undefined;
  // VS Code's explorer and some file managers drag file:// URLs: those are the real paths, nothing to upload
  const paths = fileUrlPaths(data.getData('text/uri-list'));
  if (paths.length) return { paths, files: [], folders: [] };
  const files: File[] = [];
  const folders: FileSystemDirectoryEntry[] = [];
  const items = Array.from(data.items ?? []).filter((i) => i.kind === 'file');
  for (const item of items) {
    const entry = item.webkitGetAsEntry?.();
    if (entry?.isDirectory) { folders.push(entry as FileSystemDirectoryEntry); continue; }
    const f = item.getAsFile();
    if (f) files.push(f);
  }
  if (!items.length) files.push(...Array.from(data.files ?? []));
  return files.length || folders.length ? { paths: [], files, folders } : undefined;
}

/** Local paths from a text/uri-list; file:///C:/a%20b -> C:\a b on Windows, //host/share -> \\host\share. */
export function fileUrlPaths(uriList: string): string[] {
  const out: string[] = [];
  for (const line of uriList.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !/^file:/i.test(t)) continue;
    try {
      const u = new URL(t);
      const p = decodeURIComponent(u.pathname);
      if (u.host) out.push(`\\\\${u.host}${p.replace(/\//g, '\\')}`);
      else if (/^\/[a-zA-Z]:/.test(p)) out.push(p.slice(1).replace(/\//g, '\\'));
      else out.push(p);
    } catch { /* not a valid URL: skip it */ }
  }
  return out;
}

/** Uploads the dropped files and returns every path to insert, ready to type (quoted where needed). */
export async function droppedPaths(id: string, d: Dropped): Promise<string> {
  const uploaded = await Promise.all(d.files.map((f) => api.uploadFile(id, f)));
  const folders: string[] = [];
  for (const dir of d.folders) {
    const root = await uploadFolder(id, dir).catch((e: Error) => { toast(e.message, 'error', 8000); return undefined; });
    if (root) folders.push(root);
  }
  const all = d.paths.concat(uploaded, folders);
  return all.length ? all.map(pathForTerminal).join(' ') + ' ' : '';
}

const FOLDER_MAX_FILES = 1000;
const FOLDER_MAX_BYTES = 200 * 1024 * 1024;
const SKIPPED = (name: string) => name.startsWith('.') || name === 'node_modules';

/** Every file under a dropped folder, with its path inside it (folder name first). Hidden items and node_modules are left out. */
async function folderFiles(dir: FileSystemDirectoryEntry): Promise<{ file: File; rel: string }[]> {
  const out: { file: File; rel: string }[] = [];
  let bytes = 0;
  const walk = async (d: FileSystemDirectoryEntry, prefix: string): Promise<void> => {
    const reader = d.createReader();
    for (;;) {
      // readEntries hands out the listing in batches until it returns an empty one
      const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return;
      for (const e of batch) {
        if (SKIPPED(e.name)) continue;
        if (e.isDirectory) { await walk(e as FileSystemDirectoryEntry, `${prefix}/${e.name}`); continue; }
        const file = await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej));
        out.push({ file, rel: `${prefix}/${e.name}` });
        bytes += file.size;
        if (out.length > FOLDER_MAX_FILES || bytes > FOLDER_MAX_BYTES) {
          throw new Error(`"${dir.name}" is too big to copy here (over ${FOLDER_MAX_FILES} files or ${FOLDER_MAX_BYTES / 1024 / 1024} MB). Drag it from your editor's file tree, or type its path.`);
        }
      }
    }
  };
  await walk(dir, dir.name);
  return out;
}

/**
 * A dropped folder: the browser does not reveal where it is on disk, so it is copied under the session, file by
 * file with its structure, and the copy's path is used. Returns undefined for a folder with nothing to copy.
 */
async function uploadFolder(id: string, dir: FileSystemDirectoryEntry): Promise<string | undefined> {
  const files = await folderFiles(dir);
  if (!files.length) {
    toast(`"${dir.name}" has no files to copy.`, 'error', 6000);
    return undefined;
  }
  const drop = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  let root = '';
  for (let i = 0; i < files.length; i += 6) {
    const roots = await Promise.all(files.slice(i, i + 6).map((f) => api.uploadFolderFile(id, drop, f.rel, f.file)));
    root = roots[0]!;
  }
  return root;
}

/** Drag events worth accepting: files, or file links from an editor. */
export function isFileDrag(e: DragEvent | ReactDragEvent): boolean {
  const types = Array.from(e.dataTransfer?.types ?? []);
  return types.includes('Files') || types.includes('text/uri-list');
}

/** A path as typed into a terminal: single-quoted when it holds spaces or characters a shell would act on. */
export function pathForTerminal(p: string): string {
  return /[^\w./~:@%+=,\\-]/.test(p) ? `'${p.replace(/'/g, `'\\''`)}'` : p;
}

