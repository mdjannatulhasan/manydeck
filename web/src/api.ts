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
export interface Dropped { paths: string[]; files: File[]; folders: number }

/**
 * Reads a drop or paste synchronously (the data is gone after the event). Undefined when it carries no files, so plain
 * text keeps its normal handling.
 */
export function droppedFrom(data: DataTransfer | null): Dropped | undefined {
  if (!data) return undefined;
  // VS Code's explorer and some file managers drag file:// URLs: those are the real paths, nothing to upload
  const paths = fileUrlPaths(data.getData('text/uri-list'));
  if (paths.length) return { paths, files: [], folders: 0 };
  const files: File[] = [];
  let folders = 0;
  const items = Array.from(data.items ?? []).filter((i) => i.kind === 'file');
  for (const item of items) {
    if (item.webkitGetAsEntry?.()?.isDirectory) { folders++; continue; }
    const f = item.getAsFile();
    if (f) files.push(f);
  }
  if (!items.length) files.push(...Array.from(data.files ?? []));
  return files.length || folders ? { paths: [], files, folders } : undefined;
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
  if (d.folders) toast(`${d.folders === 1 ? 'A folder' : `${d.folders} folders`} cannot be dropped from here. Drag it from your editor's file tree, or type its path.`, 'error', 7000);
  const uploaded = await Promise.all(d.files.map((f) => api.uploadFile(id, f)));
  const all = d.paths.concat(uploaded);
  return all.length ? all.map(pathForTerminal).join(' ') + ' ' : '';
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

