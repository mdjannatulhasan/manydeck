import type {
  AppState, BroadcastRequest, ChatMessage, CreateSessionRequest, FsListing, HistoryEntry, Profile,
  SearchHit, SendInputRequest, Session, Settings, Template,
} from '@shared/types';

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
  renameSession: (id: string, title: string) => req<Session>('PATCH', `/sessions/${enc(id)}`, { title }),
  killSession: (id: string, forget = false) => req<unknown>('DELETE', `/sessions/${enc(id)}${forget ? '?forget=1' : ''}`),
  sendInput: (id: string, r: SendInputRequest) => req<unknown>('POST', `/sessions/${enc(id)}/input`, r),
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
