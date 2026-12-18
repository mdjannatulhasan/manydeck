import { createHmac } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { closeSync, existsSync, openSync, readFileSync, readSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, parse as parsePath, resolve } from 'node:path';
import type { IncomingMessage } from 'node:http';
import { listClaudeHistory, installShellWrap, uninstallShellWrap } from '../core/index.js';
import type {
  AppState,
  BroadcastRequest,
  CreateSessionRequest,
  FsListing,
  HookEvent,
  SendInputRequest,
  Settings,
  Template,
} from '../shared/types.js';
import type { ProfileService } from './profiles.js';
import type { SessionManager } from './sessions/manager.js';
import type { ConfigStore } from './store.js';
import { ApiError, errMsg, randomToken, tokenEquals } from './util.js';
import type { BroadcastFn } from './ws.js';

export interface AppDeps {
  version: string;
  mdHome: string;
  home: string;
  token: string;
  hookSecret: string;
  tmuxInstalled: boolean;
  config: ConfigStore;
  profiles: ProfileService;
  manager: SessionManager;
  staticDir: string;
  broadcast: BroadcastFn;
  getPort: () => number;
  extraOrigins: string[];
  onShutdown?: () => void;
}

export const COOKIE = 'md_token';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function allowedHosts(port: number, extra: string[]): Set<string> {
  const s = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  for (const o of extra) {
    try {
      s.add(new URL(o).host);
    } catch {
      /* ignore bad entry */
    }
  }
  return s;
}

export function allowedOrigins(port: number, extra: string[]): Set<string> {
  return new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...extra]);
}

/** Types a browser can show safely. HTML, SVG and scripts are deliberately absent: they are served as plain text. */
const VIEW_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.ico': 'image/x-icon', '.avif': 'image/avif', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'text/plain; charset=utf-8',
};

/**
 * Signed links to /api/file. A tab opened from the dashboard does not always carry the login cookie (some browsers
 * drop SameSite=Strict cookies on new tabs), so each link carries its own permission instead: an HMAC of the path,
 * session and expiry keyed by the server token. It opens that one path only, for an hour, and cannot be altered.
 */
const LINK_TTL_MS = 60 * 60 * 1000;
export function signFileLink(token: string, path: string, session = '', now = Date.now()): string {
  const exp = String(now + LINK_TTL_MS);
  const sig = createHmac('sha256', token).update(`file\n${path}\n${session}\n${exp}`).digest('base64url');
  const q = new URLSearchParams({ path, ...(session ? { session } : {}), exp, sig });
  return `/api/file?${q.toString()}`;
}
export function fileLinkValid(token: string, query: Record<string, unknown>, now = Date.now()): boolean {
  const [path, session, exp, sig] = ['path', 'session', 'exp', 'sig'].map((k) => (typeof query[k] === 'string' ? (query[k] as string) : ''));
  if (!path || !exp || !sig || !(Number(exp) > now)) return false;
  const want = createHmac('sha256', token).update(`file\n${path}\n${session}\n${exp}`).digest('base64url');
  return tokenEquals(sig, want);
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** A plain folder listing whose entries open through /api/file (served sandboxed: no script runs). */
export function folderPage(dir: string, href: (p: string) => string, note?: string): string {
  let entries: { name: string; isDir: boolean; size: number }[] = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true }).map((e) => {
      const st = statSync(join(dir, e.name), { throwIfNoEntry: false });
      return { name: e.name, isDir: !!st?.isDirectory(), size: st?.size ?? 0 };
    });
  } catch (e) {
    note = `${note ? note + ' ' : ''}Cannot read this folder: ${errMsg(e)}`;
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  const link = (p: string, label: string) => `<a href="${esc(href(p))}">${esc(label)}</a>`;
  const kb = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const parent = dirname(dir) !== dir ? `<li>${link(dirname(dir), '../')}</li>` : '';
  const rows = entries.map((e) => `<li>${link(join(dir, e.name), e.isDir ? e.name + '/' : e.name)}${e.isDir ? '' : ` <span>${kb(e.size)}</span>`}</li>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>${esc(basename(dir) || dir)}</title>
<style>body{font:14px/1.6 ui-monospace,Menlo,Consolas,monospace;margin:24px;background:#0e1116;color:#d6dae1}a{color:#7c9cff;text-decoration:none}a:hover{text-decoration:underline}ul{list-style:none;padding:0}span{color:#5c6370;margin-left:8px}.note{color:#e8b64a}</style>
<h3>${esc(dir)}</h3>${note ? `<p class="note">${esc(note)}</p>` : ''}<ul>${parent}${rows}</ul>${entries.length ? '' : '<p>(empty)</p>'}`;
}

/** True when the start of a file has no NUL bytes, i.e. it is text worth showing in the browser. */
function looksLikeText(p: string): boolean {
  try {
    const fd = openSync(p, 'r');
    const buf = Buffer.alloc(8192);
    const n = readSync(fd, buf, 0, buf.length, 0);
    closeSync(fd);
    return !buf.subarray(0, n).includes(0);
  } catch {
    return false;
  }
}

/** A file name safe to create: no folders, no control or shell-awkward characters, not hidden, not too long. */
export function uploadName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\x00-\x1f<>:"|?*`$;&!\\]/g, '_').replace(/^[.\s]+/, '').trim().slice(-120);
  return clean || 'file';
}

/** Token from query (?token=), cookie, or Authorization header. */
export function tokenFromRequest(req: Pick<IncomingMessage, 'headers' | 'url'>): { token?: string; fromQuery: boolean } {
  try {
    const u = new URL(req.url ?? '/', 'http://x');
    const q = u.searchParams.get('token');
    if (q) return { token: q, fromQuery: true };
  } catch {
    /* ignore */
  }
  const auth = req.headers.authorization;
  if (auth && /^bearer /i.test(auth)) return { token: auth.slice(7).trim(), fromQuery: false };
  const c = parseCookies(req.headers.cookie)[COOKIE];
  return { token: c, fromQuery: false };
}

export function buildState(d: AppDeps): AppState {
  return {
    version: d.version,
    platform: process.platform,
    tmuxAvailable: d.tmuxInstalled,
    home: d.home,
    profiles: d.profiles.listPublic(),
    sessions: d.manager.list(),
    templates: d.config.data.templates,
    settings: d.config.data.settings,
  };
}

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
  (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve()
      .then(() => fn(req, res))
      .catch(next);
  };

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

const PLACEHOLDER = `<!doctype html><meta charset="utf-8"><title>manydeck</title>
<body style="font-family:system-ui;background:#111;color:#ddd;padding:2rem">
<h1>manydeck</h1><p>The web UI has not been built yet (<code>npm run build:web</code>). The API is running at <code>/api/state</code>.</p>`;

export function createApp(d: AppDeps): express.Express {
  const app = express();
  app.disable('x-powered-by');

  // 1. DNS-rebinding guard
  app.use((req, res, next) => {
    const host = req.headers.host;
    if (!host || !allowedHosts(d.getPort(), d.extraOrigins).has(host.toLowerCase())) {
      res.status(403).type('text/plain').send('forbidden host');
      return;
    }
    next();
  });

  // 2. CSRF-ish guard: state-changing requests must be same-origin when Origin is present
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !allowedOrigins(d.getPort(), d.extraOrigins).has(origin)) {
      res.status(403).type('text/plain').send('forbidden origin');
      return;
    }
    next();
  });

  app.use(express.json({ limit: '5mb' }));

  // 3. hook-secret routes (not token authenticated)
  const hookAuth = (req: Request, res: Response, next: NextFunction): void => {
    if (!tokenEquals(req.headers['x-manydeck-hook'] as string | undefined, d.hookSecret)) {
      res.status(401).json({ error: 'bad hook secret' });
      return;
    }
    next();
  };
  app.post('/api/hook', hookAuth, (req, res) => {
    const body = (req.body ?? {}) as Partial<HookEvent>;
    if (typeof body.event !== 'string') {
      res.status(400).json({ error: 'event required' });
      return;
    }
    const tracked = d.manager.hook({ sessionId: str(body.sessionId), event: body.event, payload: (body.payload ?? {}) as Record<string, unknown> });
    res.json({ ok: true, tracked });
  });
  app.post(
    '/api/register',
    hookAuth,
    wrap(async (req, res) => {
      const id = str((req.body as { sessionId?: unknown })?.sessionId);
      if (!id) throw new ApiError(400, 'sessionId required');
      const s = await d.manager.register(id);
      res.json({ ok: !!s, session: s ?? null });
    }),
  );

  // 4. token auth for everything else (a signed /api/file link carries its own permission)
  app.use((req, res, next) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/api/file' && fileLinkValid(d.token, req.query as Record<string, unknown>)) {
      next();
      return;
    }
    const { token, fromQuery } = tokenFromRequest(req);
    if (!tokenEquals(token, d.token)) {
      if (req.path.startsWith('/api')) res.status(401).json({ error: 'unauthorized' });
      else res.status(401).type('text/plain').send('manydeck: missing or invalid token. Open the URL printed by `manydeck start`.');
      return;
    }
    if (fromQuery) {
      // Lax, not Strict: a link opened from outside the browser (QR scanner, chat app) is a cross-site navigation, and a
      // Strict cookie set here would be withheld from the redirect to / that follows. Cross-site requests that change
      // anything are still refused by the host and origin checks above.
      res.cookie(COOKIE, d.token, { httpOnly: true, sameSite: 'lax', path: '/' });
      if (req.method === 'GET' && req.path === '/') {
        res.redirect(302, '/');
        return;
      }
    }
    next();
  });

  const api = express.Router();

  api.get('/state', (_req, res) => res.json(buildState(d)));

  // ----- profiles -----
  api.post('/profiles/rescan', wrap(async (_req, res) => {
    const list = await d.profiles.rescan();
    await reinstallWrapIfNeeded(d);
    d.broadcast({ t: 'profiles', profiles: list });
    res.json(list);
  }));
  api.post('/profiles', wrap((req, res) => {
    const p = d.profiles.add((req.body ?? {}) as never);
    d.broadcast({ t: 'profiles', profiles: d.profiles.listPublic() });
    res.status(201).json(p);
  }));
  api.patch('/profiles/:id', wrap((req, res) => {
    const p = d.profiles.patch(req.params.id!, (req.body ?? {}) as never);
    d.broadcast({ t: 'profiles', profiles: d.profiles.listPublic() });
    res.json(p);
  }));
  api.delete('/profiles/:id', wrap((req, res) => {
    d.profiles.remove(req.params.id!);
    d.broadcast({ t: 'profiles', profiles: d.profiles.listPublic() });
    res.json({ ok: true });
  }));
  api.post('/profiles/:id/hooks', wrap(async (req, res) => {
    const p = await d.profiles.installHooks(req.params.id!);
    d.broadcast({ t: 'profiles', profiles: d.profiles.listPublic() });
    res.json(p);
  }));
  api.delete('/profiles/:id/hooks', wrap(async (req, res) => {
    const p = await d.profiles.uninstallHooks(req.params.id!);
    d.broadcast({ t: 'profiles', profiles: d.profiles.listPublic() });
    res.json(p);
  }));
  api.get('/profiles/:id/history', wrap(async (req, res) => {
    const p = d.profiles.get(req.params.id!);
    if (!p) throw new ApiError(404, 'unknown profile');
    if (p.tool !== 'claude') {
      res.json([]);
      return;
    }
    res.json(await listClaudeHistory(d.profiles.claudeDir(p), 100));
  }));

  // ----- sessions -----
  api.post('/sessions', wrap(async (req, res) => {
    const body = (req.body ?? {}) as Partial<CreateSessionRequest>;
    if (!body.profileId || !body.cwd) throw new ApiError(400, 'profileId and cwd are required');
    const profile = d.profiles.get(body.profileId);
    if (!profile) throw new ApiError(404, `unknown profile ${body.profileId}`);
    const sessions = await d.manager.create(body as CreateSessionRequest, profile);
    res.status(201).json(sessions);
  }));
  api.post('/sessions/:id/resume', wrap(async (req, res) => {
    const session = d.manager.get(req.params.id!);
    if (!session) throw new ApiError(404, `unknown session ${req.params.id}`);
    const profile = d.profiles.get(session.profileId);
    if (!profile) throw new ApiError(404, `unknown profile ${session.profileId}`);
    res.json(await d.manager.resume(session.id, profile));
  }));
  api.patch('/sessions/:id', wrap(async (req, res) => {
    const title = str((req.body as { title?: unknown })?.title);
    if (title === undefined || !title.trim()) throw new ApiError(400, 'title required');
    res.json(await d.manager.rename(req.params.id!, title.trim()));
  }));
  api.delete('/sessions/:id', wrap(async (req, res) => {
    const forget = req.query.forget === '1' || req.query.forget === 'true';
    await d.manager.kill(req.params.id!, forget);
    res.json({ ok: true });
  }));
  api.post('/sessions/:id/input', wrap(async (req, res) => {
    const body = (req.body ?? {}) as Partial<SendInputRequest>;
    if (typeof body.text !== 'string') throw new ApiError(400, 'text required');
    await d.manager.sendText(req.params.id!, body.text, body.submit !== false);
    res.json({ ok: true });
  }));
  // A pasted image: the browser cannot hand a picture to a terminal program, so it is saved as a file and the
  // client pastes its path, which Claude Code and Codex attach as an image.
  const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
  api.post('/sessions/:id/image', express.raw({ type: Object.keys(IMAGE_TYPES), limit: '25mb' }), wrap(async (req, res) => {
    const id = req.params.id!;
    if (!d.manager.get(id)) throw new ApiError(404, `unknown session ${id}`);
    const ext = IMAGE_TYPES[String(req.headers['content-type']).split(';')[0]!.trim()];
    if (!ext || !Buffer.isBuffer(req.body) || !req.body.length) throw new ApiError(400, 'expected a png, jpeg, gif or webp image');
    const dir = join(d.mdHome, 'uploads', id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `pasted-${Date.now()}-${randomToken(3)}.${ext}`);
    writeFileSync(file, req.body, { mode: 0o600 });
    res.json({ path: file });
  }));
  // A dropped or pasted file of any type. The browser never reveals where a file lives on disk, so it is saved under
  // the session (in its own folder, keeping its name, so the agent sees what it is) and the client inserts that path.
  // A dropped folder is sent file by file with `drop` (one id per drop, made by the client) and `rel` (the path inside
  // the dropped folder): the files land in uploads/<session>/<drop>/<folder>/..., and `root` is that folder.
  api.post('/sessions/:id/file', express.raw({ type: () => true, limit: '100mb' }), wrap(async (req, res) => {
    const id = req.params.id!;
    if (!d.manager.get(id)) throw new ApiError(404, `unknown session ${id}`);
    if (!Buffer.isBuffer(req.body)) throw new ApiError(400, 'expected the file as the request body');
    const drop = typeof req.query.drop === 'string' ? req.query.drop : undefined;
    if (drop !== undefined && !/^\d{1,16}-[0-9a-f]{1,16}$/.test(drop)) throw new ApiError(400, 'bad drop id');
    const segs = drop !== undefined ? String(req.query.rel ?? '').split(/[\\/]/).filter((x) => x && x !== '.' && x !== '..').map(uploadName) : [];
    if (drop !== undefined && segs.length < 2) throw new ApiError(400, 'rel must be <folder>/<file>');
    const dir = join(d.mdHome, 'uploads', id, drop ?? `${Date.now()}-${randomToken(3)}`);
    const file = drop !== undefined ? join(dir, ...segs) : join(dir, uploadName(String(req.query.name ?? '')));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, req.body, { mode: 0o600 });
    res.json(drop !== undefined ? { path: file, root: join(dir, segs[0]!) } : { path: file });
  }));
  api.post('/broadcast', wrap(async (req, res) => {
    const body = (req.body ?? {}) as Partial<BroadcastRequest>;
    if (typeof body.text !== 'string' || !Array.isArray(body.sessionIds)) throw new ApiError(400, 'text and sessionIds required');
    const sent: string[] = [];
    const failed: string[] = [];
    await Promise.all(
      body.sessionIds.map(async (id) => {
        try {
          await d.manager.sendText(String(id), body.text!, body.submit !== false);
          sent.push(String(id));
        } catch {
          failed.push(String(id));
        }
      }),
    );
    res.json({ sent, failed });
  }));
  api.get('/sessions/:id/chat', wrap(async (req, res) => {
    const after = Number(req.query.after ?? 0) || 0;
    res.json(await d.manager.chat(req.params.id!, after));
  }));
  api.get('/sessions/:id/log', wrap((req, res) => {
    const tail = Number(req.query.tail ?? 500);
    res.json(d.manager.logTail(req.params.id!, Number.isFinite(tail) ? Math.min(Math.max(tail, 0), 50000) : 500));
  }));
  api.get('/search', (req, res) => {
    res.json(d.manager.search(str(req.query.q) ?? '', 200));
  });

  // ----- fs -----
  // Opens a path clicked in a terminal in a browser tab: a file is shown, a folder is listed, and a missing path shows
  // its nearest existing folder. Relative paths are resolved in the session's folder (`session`). Read-only: whoever
  // holds the token already has a shell, so this gives no new access. Nothing is executed, and markup is shown as text
  // so a file can never run script on the dashboard's origin. HEAD answers 200 only for an existing file or folder.
  api.get('/file', (req, res) => {
    const raw = String(req.query.path ?? '');
    const cwd = req.query.session ? d.manager.get(String(req.query.session))?.cwd : undefined;
    let p = raw === '~' || raw.startsWith('~/') ? join(d.home, raw.slice(1)) : raw;
    if (p && !isAbsolute(p) && cwd) p = resolve(cwd, p);
    const st = p && isAbsolute(p) ? statSync(p, { throwIfNoEntry: false }) : undefined;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', 'sandbox');
    if (!st || (!st.isFile() && !st.isDirectory())) {
      // the nearest folder that does exist, so a click on a stale or cut-off path still lands somewhere useful
      let dir = p && isAbsolute(p) ? dirname(p) : '';
      while (dir && !statSync(dir, { throwIfNoEntry: false })?.isDirectory() && dirname(dir) !== dir) dir = dirname(dir);
      if (req.method === 'HEAD' || !dir) {
        res.status(404).type('text/plain').send(`not found: ${raw}`);
        return;
      }
      res.status(404).type('html').send(folderPage(dir, (x) => signFileLink(d.token, x), `Not found: ${p}. Showing the nearest folder that exists.`));
      return;
    }
    if (st.isDirectory()) {
      res.type('html').send(req.method === 'HEAD' ? '' : folderPage(p, (x) => signFileLink(d.token, x)));
      return;
    }
    const type = VIEW_TYPES[extname(p).toLowerCase()] ?? (st.size < 2_000_000 && looksLikeText(p) ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    res.setHeader('Content-Type', type);
    if (type === 'application/octet-stream') res.attachment(basename(p));
    res.sendFile(p, { dotfiles: 'allow', headers: { 'Content-Type': type } }, (err) => {
      if (err && !res.headersSent) res.status(500).type('text/plain').send(errMsg(err));
    });
  });
  api.post('/file-link', wrap((req, res) => {
    const body = (req.body ?? {}) as { path?: unknown; session?: unknown };
    if (typeof body.path !== 'string' || !body.path) throw new ApiError(400, 'path required');
    res.json({ url: signFileLink(d.token, body.path, typeof body.session === 'string' ? body.session : '') });
  }));
  api.get('/fs', wrap((req, res) => {
    const p = resolve(str(req.query.path) || d.home);
    let st;
    try {
      st = statSync(p);
    } catch {
      throw new ApiError(404, `no such path: ${p}`);
    }
    if (!st.isDirectory()) throw new ApiError(400, `not a directory: ${p}`);
    let names: string[] = [];
    try {
      names = readdirSync(p);
    } catch (e) {
      throw new ApiError(403, errMsg(e));
    }
    const entries: FsListing['entries'] = [];
    for (const name of names.slice(0, 5000)) {
      try {
        entries.push({ name, isDir: statSync(resolve(p, name)).isDirectory() });
      } catch {
        /* broken link or permission: skip */
      }
    }
    entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    const parent = parsePath(p).root === p ? null : dirname(p);
    const listing: FsListing = { path: p, parent, home: d.home, entries, recents: d.config.data.recents };
    res.json(listing);
  }));
  api.post('/fs/mkdir', wrap((req, res) => {
    const p = str((req.body as { path?: unknown })?.path);
    if (!p) throw new ApiError(400, 'path required');
    const abs = resolve(p);
    try {
      mkdirSync(abs, { recursive: true });
    } catch (e) {
      throw new ApiError(400, errMsg(e));
    }
    res.status(201).json({ path: abs });
  }));

  // ----- templates -----
  const pushTemplates = (): void => d.broadcast({ t: 'templates', templates: d.config.data.templates });
  api.get('/templates', (_req, res) => res.json(d.config.data.templates));
  api.post('/templates', wrap((req, res) => {
    const b = (req.body ?? {}) as Partial<Template>;
    if (typeof b.name !== 'string' || !b.name.trim() || typeof b.text !== 'string') throw new ApiError(400, 'name and text required');
    const t: Template = { id: randomToken(4), name: b.name.trim(), text: b.text };
    d.config.data.templates.push(t);
    d.config.save();
    pushTemplates();
    res.status(201).json(t);
  }));
  api.patch('/templates/:id', wrap((req, res) => {
    const t = d.config.data.templates.find((x) => x.id === req.params.id);
    if (!t) throw new ApiError(404, 'unknown template');
    const b = (req.body ?? {}) as Partial<Template>;
    if (typeof b.name === 'string' && b.name.trim()) t.name = b.name.trim();
    if (typeof b.text === 'string') t.text = b.text;
    d.config.save();
    pushTemplates();
    res.json(t);
  }));
  api.delete('/templates/:id', wrap((req, res) => {
    const before = d.config.data.templates.length;
    d.config.data.templates = d.config.data.templates.filter((x) => x.id !== req.params.id);
    if (d.config.data.templates.length === before) throw new ApiError(404, 'unknown template');
    d.config.save();
    pushTemplates();
    res.json({ ok: true });
  }));

  // ----- settings / shell wrap -----
  api.patch('/settings', wrap((req, res) => {
    const b = (req.body ?? {}) as Partial<Settings>;
    const s = d.config.data.settings;
    for (const k of ['sound', 'desktopNotifications', 'autoInstallHooks'] as const) {
      if (typeof b[k] === 'boolean') s[k] = b[k]!;
    }
    d.config.save();
    d.broadcast({ t: 'settings', settings: s });
    res.json(s);
  }));
  api.post('/shell-wrap', wrap(async (_req, res) => {
    let files: string[];
    try {
      ({ files } = await installShellWrap(d.profiles.list(), { home: d.home, mdHome: d.mdHome, platform: process.platform }));
    } catch (e) {
      throw new ApiError(500, errMsg(e));
    }
    d.config.data.settings.shellWrapInstalled = true;
    d.config.data.settings.autoInstallShellWrap = true;
    d.config.save();
    d.broadcast({ t: 'settings', settings: d.config.data.settings });
    res.json({ files, settings: d.config.data.settings });
  }));
  api.delete('/shell-wrap', wrap(async (_req, res) => {
    let files: string[];
    try {
      ({ files } = await uninstallShellWrap({ home: d.home, mdHome: d.mdHome, platform: process.platform }));
    } catch (e) {
      throw new ApiError(500, errMsg(e));
    }
    d.config.data.settings.shellWrapInstalled = false;
    d.config.data.settings.autoInstallShellWrap = false;
    d.config.save();
    d.broadcast({ t: 'settings', settings: d.config.data.settings });
    res.json({ files, settings: d.config.data.settings });
  }));

  api.post('/shutdown', (_req, res) => {
    res.json({ ok: true });
    setTimeout(() => d.onShutdown?.(), 50);
  });

  api.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });
  app.use('/api', api);

  // ----- static -----
  const indexHtml = resolve(d.staticDir, 'index.html');
  if (existsSync(indexHtml)) {
    app.use(express.static(d.staticDir, { index: 'index.html' }));
    app.get('*', (_req, res) => {
      res.type('html').send(readFileSync(indexHtml));
    });
  } else {
    app.get('*', (_req, res) => {
      res.type('html').send(PLACEHOLDER);
    });
  }

  // ----- errors -----
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    void _next;
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const status = (err as { status?: number; statusCode?: number })?.status ?? (err as { statusCode?: number })?.statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ error: errMsg(err) });
      return;
    }
    console.error('[manydeck] request error:', errMsg(err));
    res.status(500).json({ error: errMsg(err) });
  });

  return app;
}

async function reinstallWrapIfNeeded(d: AppDeps): Promise<void> {
  if (!d.config.data.settings.shellWrapInstalled) return;
  try {
    await installShellWrap(d.profiles.list(), { home: d.home, mdHome: d.mdHome, platform: process.platform });
  } catch (e) {
    console.error('[manydeck] could not refresh shell wrappers:', errMsg(e));
  }
}
