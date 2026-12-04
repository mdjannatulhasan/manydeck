import { EventEmitter } from 'node:events';
import { rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  createStatusDetector,
  readTranscript,
  readTranscriptMeta,
  resumeArgs,
  type StatusDetector,
} from '../../core/index.js';
import type {
  ChatMessage,
  CreateSessionRequest,
  HookEvent,
  Profile,
  SearchHit,
  Session,
  SessionStatus,
} from '../../shared/types.js';
import { logPath, readLogLines, removeLog, SessionLog } from '../logs.js';
import type { MdPaths } from '../util.js';
import { ApiError, errMsg, shortId, sleep } from '../util.js';
import type { SessionBackend } from './backend.js';
import type { TmuxBackend } from './tmux.js';
import type { StateFile, StateStore } from '../store.js';

export interface ManagerOptions {
  paths: MdPaths;
  tmux?: TmuxBackend;
  pty: SessionBackend;
  preferred: 'tmux' | 'pty';
  state: StateStore;
  getProfile: (id: string) => Profile | undefined;
  /** Profile owning a Claude transcript file (by config dir); used to label external sessions. */
  profileForTranscript?: (transcriptPath: string) => Profile | undefined;
  /** Claude Code does not record its context window size: the profile's settings may say (e.g. a "[1m]" model) */
  claudeContextWindow?: (profileId: string) => number | undefined;
  /** Claude sessions running outside manydeck right now (from Claude Code's own per-process registry). */
  listExternal?: () => Promise<ExternalInfo[]>;
  onRecentCwd?: (cwd: string) => void;
  pollMs?: number;
  tickMs?: number;
}

export interface ExternalInfo {
  /** stable identity while the session runs: the tool's session id, or a process id for tools without one */
  key: string;
  profileId: string;
  toolSessionId?: string;
  transcriptPath?: string;
  cwd: string;
  name?: string;
  /** undefined: the tool gives no status (listed as running, nothing more) */
  busy?: boolean;
  /** true when `busy` should be followed on every scan (tools without hooks) */
  pollStatus?: boolean;
}

interface Entry {
  session: Session;
  /** external sessions: ExternalInfo.key it was listed under */
  extKey?: string;
  backend: SessionBackend | undefined;
  detector: StatusDetector | undefined;
  log: SessionLog;
  ended: boolean;
  lastDataAt: number;
  sawOutput: boolean;
}

interface ChatSub {
  line: number;
  needsReset: boolean;
}

/** Replies xterm.js generates itself (device attributes, cursor position, focus, colour queries): not user typing. */
export function isTerminalReport(data: string): boolean {
  return data !== '' && TERMINAL_REPORT_RE.test(data);
}

export interface ManagerEvents {
  session: [Session];
  removed: [string];
  refresh: [string]; // the session's scrollback was rebuilt: attached terminals should replay it
  output: [string, string];
  chat: [string, string, ChatMessage[], boolean]; // clientId, sessionId, messages, reset
}

const MAX_ENDED_KEPT = 100;
const REFLOW_SETTLE_MS = 600;
const EXTERNAL_NOTICE =
  'This session runs in your own terminal, outside manydeck.\r\n' +
  'manydeck can watch it (status and the Chat tab) but cannot show or control its terminal.\r\n';
// eslint-disable-next-line no-control-regex
const TERMINAL_REPORT_RE = /^(?:\x1b\[[?>]?[0-9;]*[cRIO]|\x1b\[\d+;\d+;\d+t|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

export class SessionManager extends EventEmitter {
  private entries = new Map<string, Entry>();
  private pending = new Set<string>();
  private focus = new Map<string, string | null>();
  private chatSubs = new Map<string, Map<string, ChatSub>>(); // sessionId -> clientId -> sub
  private pollTimer: NodeJS.Timeout | undefined;
  private tickTimer: NodeJS.Timeout | undefined;
  private chatTimer: NodeJS.Timeout | undefined;
  private metaTimer: NodeJS.Timeout | undefined;
  private metaSeen = new Map<string, number>(); // sessionId -> transcript mtime last read
  private disposed = false;
  private polling = false;
  private rawOffsets: Record<string, number> = {};
  private chatPolling = false;
  private externalPolling = false;
  /** external entries that Claude's registry has listed: only these are ended when the registry drops them */
  private inRegistry = new Set<string>();
  private reflowTimers = new Map<string, NodeJS.Timeout>();
  /** the size a terminal on screen last reported: new sessions start at it, so showing them does not resize them */
  private viewSize = { cols: 120, rows: 32 };
  /**
   * Watch-only sessions the user dismissed: neither the registry scan nor their hooks bring them back while that run
   * lasts. Dropped once the registry stops listing it (or its SessionEnd hook), so a later run shows again.
   */
  private dismissed: Record<string, { listed: boolean }> = {};

  constructor(private readonly opts: ManagerOptions) {
    super();
    const onData = (id: string, data: string): void => this.handleData(id, data);
    const onRaw = (id: string, data: string): void => this.handleRaw(id, data);
    const onExit = (id: string, code?: number, output?: string): void => this.handleExit(id, code, output);
    for (const b of this.backends()) {
      b.onData(onData);
      b.onRaw(onRaw);
      b.onExit(onExit);
    }
  }

  private backends(): SessionBackend[] {
    return this.opts.tmux ? [this.opts.tmux, this.opts.pty] : [this.opts.pty];
  }

  private backendFor(kind: 'tmux' | 'pty'): SessionBackend | undefined {
    return kind === 'tmux' ? this.opts.tmux : this.opts.pty;
  }

  // ---------- lifecycle ----------

  async init(): Promise<void> {
    const { sessions: persisted, rawOffsets, dismissed } = this.opts.state.load();
    this.rawOffsets = rawOffsets;
    this.dismissed = dismissed;
    const byId = new Map(persisted.map((s) => [s.id, s]));
    if (this.opts.tmux) {
      let infos: Awaited<ReturnType<TmuxBackend['list']>> = [];
      try {
        infos = await this.opts.tmux.list();
      } catch (e) {
        console.error('[manydeck] tmux list failed:', errMsg(e));
      }
      for (const info of infos) await this.adopt(info, byId.get(info.id));
    }
    for (const s of persisted) {
      if (this.entries.has(s.id)) continue;
      if (s.origin === 'external' && !s.toolSessionId) continue; // process-only entry: nothing to keep once it is gone
      const session: Session = { ...s };
      if (session.status !== 'ended') {
        session.status = 'ended';
        session.statusReason = session.backend === 'pty' ? 'Server stopped' : 'Session ended';
        session.lastStatusChangeAt = Date.now();
      }
      this.entries.set(s.id, this.makeEntry(session, undefined, undefined, true));
    }
    for (const e of [...this.entries.values()]) if (!e.ended) this.dropEnded(e); // rows that piled up before
    await this.pollExternal();
    this.pollTimer = setInterval(() => {
      void this.pollBackends();
      void this.pollExternal();
    }, this.opts.pollMs ?? 2000);
    this.tickTimer = setInterval(() => this.tick(), this.opts.tickMs ?? 1000);
    this.chatTimer = setInterval(() => void this.pollChat(), 1000);
    this.metaTimer = setInterval(() => void this.pollMeta(), 3000);
    for (const t of [this.pollTimer, this.tickTimer, this.chatTimer, this.metaTimer]) t.unref?.();
    this.persist();
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of [this.pollTimer, this.tickTimer, this.chatTimer, this.metaTimer]) if (t) clearInterval(t);
    for (const t of this.reflowTimers.values()) clearTimeout(t);
    for (const e of this.entries.values()) {
      try {
        e.log.close();
      } catch {
        /* ignore */
      }
    }
    this.opts.state.write(this.stateFile());
    await Promise.all(this.backends().map((b) => b.dispose().catch(() => undefined)));
  }

  private makeEntry(session: Session, backend: SessionBackend | undefined, detector: StatusDetector | undefined, ended: boolean): Entry {
    return {
      session,
      backend,
      detector,
      log: new SessionLog(logPath(this.opts.paths.logs, session.id)),
      ended,
      lastDataAt: 0,
      sawOutput: false,
    };
  }

  private newDetector(entry: Entry): StatusDetector {
    const profile = this.opts.getProfile(entry.session.profileId);
    const det = createStatusDetector(profile?.tool ?? 'custom');
    det.onChange((status, reason) => this.onDetectorChange(entry, status, reason));
    return det;
  }

  // ---------- accessors ----------

  list(): Session[] {
    return [...this.entries.values()].map((e) => e.session);
  }

  get(id: string): Session | undefined {
    return this.entries.get(id)?.session;
  }

  private mustGet(id: string): Entry {
    const e = this.entries.get(id);
    if (!e) throw new ApiError(404, `unknown session ${id}`);
    return e;
  }

  private emitSession(e: Entry): void {
    this.emit('session', e.session);
    this.persist();
  }

  private persist(): void {
    if (this.disposed) return;
    this.opts.state.schedule(() => {
      this.prune();
      return this.stateFile();
    });
  }

  private stateFile(): StateFile {
    const live = { ...this.rawOffsets, ...(this.opts.tmux?.rawOffsets() ?? {}) };
    const offsets: Record<string, number> = {};
    for (const e of this.entries.values()) if (!e.ended && live[e.session.id] !== undefined) offsets[e.session.id] = live[e.session.id]!;
    this.rawOffsets = offsets;
    return { sessions: this.list(), rawOffsets: offsets, dismissed: this.dismissed };
  }

  private prune(): void {
    const ended = [...this.entries.values()].filter((e) => e.ended).sort((a, b) => b.session.lastStatusChangeAt - a.session.lastStatusChangeAt);
    for (const e of ended.slice(MAX_ENDED_KEPT)) {
      this.entries.delete(e.session.id);
      removeLog(e.log.file);
      this.removeUploads(e.session.id);
      this.opts.tmux?.removeRaw(e.session.id);
      this.emit('removed', e.session.id);
    }
  }

  private removeUploads(id: string): void {
    try {
      rmSync(join(this.opts.paths.root, 'uploads', id), { recursive: true, force: true });
    } catch (err) {
      console.warn('[manydeck] could not remove pasted images:', errMsg(err));
    }
  }

  // ---------- adoption ----------

  private async adopt(info: { id: string; profileId: string; cwd: string; title: string; origin: 'dashboard' | 'terminal'; createdAt: number }, saved?: Session): Promise<Session | undefined> {
    const tmux = this.opts.tmux;
    if (!tmux || this.entries.get(info.id) && !this.entries.get(info.id)!.ended) return this.entries.get(info.id)?.session;
    const now = Date.now();
    const session: Session = {
      ...(saved ?? {}),
      id: info.id,
      profileId: info.profileId || saved?.profileId || '',
      title: saved?.title ?? info.title ?? info.id,
      cwd: info.cwd || saved?.cwd || '',
      status: 'starting',
      statusReason: undefined,
      backend: 'tmux',
      origin: saved?.origin ?? info.origin,
      createdAt: saved?.createdAt ?? info.createdAt,
      lastActivityAt: now,
      lastStatusChangeAt: now,
      exitCode: undefined,
    };
    const entry = this.makeEntry(session, tmux, undefined, false);
    entry.detector = this.newDetector(entry);
    this.entries.set(session.id, entry);
    try {
      await tmux.startStream(session.id, undefined, undefined, { rawOffset: this.rawOffsets[session.id] });
    } catch (e) {
      this.setError(entry, e);
    }
    this.emitSession(entry);
    void this.seedDetector(entry);
    return session;
  }

  /**
   * After adopting a running session the detector has seen no output yet: feed it the current screen once so
   * prompt heuristics (e.g. a permission menu already on screen) work.
   */
  private async seedDetector(entry: Entry): Promise<void> {
    try {
      const snap = await entry.backend?.snapshot(entry.session.id);
      if (snap && !entry.ended) entry.detector?.feed(snap);
    } catch {
      /* best effort */
    }
  }

  /** POST /api/register: adopt a session created by `manydeck run` right now. */
  async register(sessionId: string): Promise<Session | undefined> {
    if (!this.opts.tmux) return undefined;
    const existing = this.entries.get(sessionId);
    if (existing && !existing.ended) return existing.session;
    const infos = await this.opts.tmux.list();
    const info = infos.find((i) => i.id === sessionId);
    if (!info) return undefined;
    return this.adopt(info);
  }

  async pollBackends(): Promise<void> {
    const tmux = this.opts.tmux;
    if (!tmux || this.polling || this.disposed) return;
    this.polling = true;
    try {
      await tmux.reapDead(this.pending);
      const infos = await tmux.list();
      const present = new Set(infos.map((i) => i.id));
      for (const info of infos) {
        if (this.pending.has(info.id)) continue;
        const e = this.entries.get(info.id);
        if (!e) await this.adopt(info);
        else if (e.ended && e.backend === undefined && e.session.backend === 'tmux') await this.adopt(info, e.session);
      }
      for (const e of [...this.entries.values()]) {
        if (e.ended || e.session.backend !== 'tmux' || this.pending.has(e.session.id) || present.has(e.session.id)) continue;
        if (!(await tmux.hasSession(e.session.id))) tmux.notifyGone(e.session.id);
      }
    } catch (e) {
      console.error('[manydeck] backend poll failed:', errMsg(e));
    } finally {
      this.polling = false;
    }
  }

  // ---------- create / kill / rename ----------

  async create(req: CreateSessionRequest, profile: Profile): Promise<Session[]> {
    let st;
    try {
      st = statSync(req.cwd);
    } catch {
      throw new ApiError(400, `cwd does not exist: ${req.cwd}`);
    }
    if (!st.isDirectory()) throw new ApiError(400, `cwd is not a directory: ${req.cwd}`);
    const count = Math.min(Math.max(Math.floor(req.count ?? 1), 1), 20);
    const kind = this.opts.preferred === 'tmux' && this.opts.tmux ? 'tmux' : 'pty';
    const backend = this.backendFor(kind)!;
    const out: Session[] = [];
    this.opts.onRecentCwd?.(req.cwd);
    for (let i = 0; i < count; i++) {
      let id = shortId();
      while (this.entries.has(id)) id = shortId();
      const baseTitle = req.title?.trim() || basename(req.cwd) || profile.name;
      const title = count > 1 ? `${baseTitle} ${i + 1}` : baseTitle;
      const now = Date.now();
      const session: Session = {
        id,
        profileId: profile.id,
        title,
        cwd: req.cwd,
        status: 'starting',
        backend: kind,
        origin: 'dashboard',
        createdAt: now,
        lastActivityAt: now,
        lastStatusChangeAt: now,
      };
      const entry = this.makeEntry(session, backend, undefined, false);
      entry.detector = this.newDetector(entry);
      this.entries.set(id, entry);
      if (req.resumeToolSessionId) {
        session.toolSessionId = req.resumeToolSessionId;
        this.dropEnded(entry);
      }
      await this.launch(entry, profile, backend);
      out.push(session);
      if (req.initialPrompt && !entry.ended) void this.deliverInitialPrompt(entry, req.initialPrompt);
    }
    return out;
  }

  private async deliverInitialPrompt(entry: Entry, text: string): Promise<void> {
    const start = Date.now();
    while (!this.disposed && !entry.ended && Date.now() - start < 45000) {
      await sleep(300);
      const s = entry.session;
      const quiet = Date.now() - entry.lastDataAt >= 3000 && entry.sawOutput;
      if (Date.now() - start >= 1500 && (s.status === 'idle' || (s.status === 'starting' && quiet))) {
        try {
          await this.sendText(s.id, text, true);
        } catch (e) {
          console.error('[manydeck] initial prompt failed:', errMsg(e));
        }
        return;
      }
    }
  }

  /**
   * Resumes an ended session's conversation in the same row, so it leaves the ended list instead of a new row being
   * added next to it. Its earlier ended copies go too.
   */
  async resume(id: string, profile: Profile): Promise<Session> {
    const e = this.mustGet(id);
    const { session } = e;
    if (!e.ended) throw new ApiError(409, `session ${id} is still running`);
    if (!session.toolSessionId || !resumeArgs(profile.tool, session.toolSessionId).length) {
      throw new ApiError(409, `session ${id} cannot be resumed`);
    }
    try {
      if (!statSync(session.cwd).isDirectory()) throw new Error();
    } catch {
      throw new ApiError(400, `folder no longer exists: ${session.cwd}`);
    }
    const kind = this.opts.preferred === 'tmux' && this.opts.tmux ? 'tmux' : 'pty';
    const backend = this.backendFor(kind)!;
    const now = Date.now();
    Object.assign(session, { profileId: profile.id, backend: kind, origin: 'dashboard', status: 'starting', lastActivityAt: now, lastStatusChangeAt: now });
    delete session.statusReason;
    delete session.exitCode;
    e.extKey = undefined;
    this.inRegistry.delete(id);
    Object.assign(e, { backend, ended: false, lastDataAt: 0, sawOutput: false, log: new SessionLog(logPath(this.opts.paths.logs, id)) });
    e.detector = this.newDetector(e);
    this.dropEnded(e);
    await this.launch(e, profile, backend);
    return session;
  }

  /** Starts the profile's program for a new or resumed entry. If that fails the entry ends with the error. */
  private async launch(entry: Entry, profile: Profile, backend: SessionBackend): Promise<void> {
    const { session } = entry;
    const { id } = session;
    this.pending.add(id);
    try {
      const args = [...profile.args];
      if (session.toolSessionId) args.push(...resumeArgs(profile.tool, session.toolSessionId));
      await backend.create({
        id,
        profileId: profile.id,
        title: session.title,
        cwd: session.cwd,
        origin: 'dashboard',
        command: profile.command,
        args,
        env: { ...profile.env, MANYDECK_SESSION_ID: id, MANYDECK_HOME: this.opts.paths.root },
        ...this.viewSize,
      });
      await backend.startStream(id, this.viewSize.cols, this.viewSize.rows);
    } catch (e) {
      this.setError(entry, e);
      entry.ended = true;
      entry.log.close();
    } finally {
      this.pending.delete(id);
    }
    this.emitSession(entry);
  }

  async kill(id: string, forget = false): Promise<void> {
    const e = this.mustGet(id);
    if (!e.ended && e.session.origin === 'external') {
      const key = e.extKey ?? e.session.toolSessionId;
      if (key) this.dismissed[key] = { listed: false };
      this.forget(e);
      this.persist();
      return;
    }
    if (!e.ended) {
      try {
        await e.backend?.kill(id);
      } catch (err) {
        console.error('[manydeck] kill failed:', errMsg(err));
      }
      if (!e.ended) this.markEnded(e, undefined, e.session.origin === 'external' ? 'Dismissed' : 'Killed');
      else if (e.session.statusReason === 'Exited') {
        e.session.statusReason = 'Killed';
        this.emitSession(e);
      }
    }
    if (forget) {
      this.forget(e);
      this.persist();
    }
  }

  /** Removes an entry with its history. */
  private forget(e: Entry): void {
    const { id } = e.session;
    e.log.close();
    removeLog(e.log.file);
    this.removeUploads(id);
    this.opts.tmux?.removeRaw(id);
    this.entries.delete(id);
    this.inRegistry.delete(id);
    this.chatSubs.delete(id);
    this.emit('removed', id);
  }

  /** Ended rows of a conversation that runs again (resumed here or in a terminal) would only pile up. */
  private dropEnded(live: Entry): void {
    const id = live.session.toolSessionId;
    if (!id) return;
    for (const e of [...this.entries.values()]) if (e !== live && e.ended && e.session.toolSessionId === id) this.forget(e);
  }

  async rename(id: string, title: string): Promise<Session> {
    const e = this.mustGet(id);
    e.session.title = title;
    try {
      await e.backend?.setTitle?.(id, title);
    } catch {
      /* metadata only */
    }
    this.emitSession(e);
    return e.session;
  }

  // ---------- input ----------

  private requireLive(id: string): Entry {
    const e = this.mustGet(id);
    if (!e.ended && e.session.origin === 'external') throw new ApiError(409, `session ${id} is watch-only: it runs in your own terminal`);
    if (e.ended || !e.backend) throw new ApiError(409, `session ${id} has ended`);
    return e;
  }

  async sendText(id: string, text: string, submit = true): Promise<void> {
    const e = this.requireLive(id);
    e.detector?.onUserInput();
    try {
      await e.backend!.paste(id, text, submit);
    } catch (err) {
      this.backendFailed(e, err);
      throw new ApiError(500, errMsg(err));
    }
  }

  writeRaw(id: string, data: string): void {
    const e = this.entries.get(id);
    if (!e || e.ended || !e.backend) return;
    // xterm.js answers terminal queries (DA, CPR, focus reports...) by itself; that is not the user typing
    if (!isTerminalReport(data)) e.detector?.onUserInput();
    try {
      e.backend.write(id, data);
    } catch (err) {
      this.backendFailed(e, err);
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    const e = this.entries.get(id);
    if (!e || e.ended || !e.backend) return;
    if (!(cols > 0 && rows > 0)) return;
    this.viewSize = { cols: Math.max(2, Math.floor(cols)), rows: Math.max(2, Math.floor(rows)) };
    const tmux = this.opts.tmux;
    const before = e.backend === tmux ? tmux?.cols(id) : undefined;
    try {
      await e.backend.resize(id, cols, rows);
    } catch (err) {
      this.backendFailed(e, err);
      return;
    }
    if (before !== undefined && before !== Math.max(2, Math.floor(cols))) this.afterWidthChange(e);
  }

  /**
   * A width change makes tmux rewrap the session's scrollback, and Claude Code then repaints only its screen: the
   * old screen stays behind in the scrollback, cut and rewrapped, once per change (switching the grid layout piles
   * up copies). Once the repaint has settled, drop that scrollback so only the clean repaint remains. The full
   * conversation stays in the Chat tab.
   */
  private afterWidthChange(e: Entry): void {
    const tmux = this.opts.tmux;
    if (!tmux || this.opts.getProfile(e.session.profileId)?.tool !== 'claude') return;
    const id = e.session.id;
    clearTimeout(this.reflowTimers.get(id));
    const timer = setTimeout(() => {
      this.reflowTimers.delete(id);
      if (e.ended || this.disposed) return;
      void tmux.clearHistory(id).then(() => this.emit('refresh', id), (err) => console.warn('[manydeck] clear-history failed:', errMsg(err)));
    }, REFLOW_SETTLE_MS);
    timer.unref?.();
    this.reflowTimers.set(id, timer);
  }

  async snapshot(id: string): Promise<string> {
    const e = this.entries.get(id);
    if (!e) return '';
    if (e.session.origin === 'external') return EXTERNAL_NOTICE;
    if (!e.ended && e.backend) {
      try {
        return await e.backend.snapshot(id);
      } catch (err) {
        this.backendFailed(e, err);
        return '';
      }
    }
    e.log.flush();
    return readLogLines(e.log.file).slice(-500).join('\r\n') + '\r\n';
  }

  /** Mark a failing backend call. If the session is really gone it ends, otherwise it shows as error. */
  private backendFailed(e: Entry, err: unknown): void {
    if (e.ended) return;
    const tmux = this.opts.tmux;
    if (e.session.backend === 'tmux' && tmux) {
      void tmux.hasSession(e.session.id).then((alive) => {
        if (!alive) tmux.notifyGone(e.session.id);
        else this.setError(e, err, true);
      });
      return;
    }
    this.setError(e, err, true);
  }

  private setError(e: Entry, err: unknown, emit = false): void {
    e.session.status = 'error';
    e.session.statusReason = errMsg(err);
    e.session.lastStatusChangeAt = Date.now();
    if (emit) this.emitSession(e);
  }

  // ---------- focus / unread ----------

  setFocus(clientId: string, sessionId: string | null): void {
    this.focus.set(clientId, sessionId);
    if (sessionId) this.markRead(sessionId);
  }

  markRead(id: string): void {
    const e = this.entries.get(id);
    if (e?.session.unread) {
      e.session.unread = false;
      this.emitSession(e);
    }
  }

  private isFocused(id: string): boolean {
    for (const v of this.focus.values()) if (v === id) return true;
    return false;
  }

  clientGone(clientId: string): void {
    this.focus.delete(clientId);
    for (const subs of this.chatSubs.values()) subs.delete(clientId);
  }

  // ---------- backend events ----------

  /** Display stream: forwarded to attached terminals only. */
  private handleData(id: string, data: string): void {
    const e = this.entries.get(id);
    if (!e || e.ended) return;
    this.emit('output', id, data);
  }

  /** Raw program output: log + status detection. */
  private handleRaw(id: string, data: string): void {
    const e = this.entries.get(id);
    if (!e || e.ended) return;
    const now = Date.now();
    e.lastDataAt = now;
    e.sawOutput = true;
    e.session.lastActivityAt = now;
    try {
      e.detector?.feed(data, now);
    } catch (err) {
      console.error('[manydeck] detector.feed failed:', errMsg(err));
    }
    e.log.write(data);
  }

  private handleExit(id: string, code?: number, output?: string): void {
    const e = this.entries.get(id);
    if (!e || e.ended) return;
    // a failed program's last line is usually why (e.g. "No conversation found with session ID: …")
    const why = output?.split('\n').map((l) => l.trim()).filter(Boolean).pop();
    if (output && !e.sawOutput) e.log.write(output.replace(/\n/g, '\r\n') + '\r\n'); // it died before its output was logged
    this.markEnded(e, code, why && `${code !== undefined ? `Exited (${code})` : 'Exited'}: ${why.slice(0, 160)}`);
  }

  private markEnded(e: Entry, exitCode: number | undefined, reason?: string): void {
    e.ended = true;
    e.session.status = 'ended';
    e.session.statusReason = reason ?? (exitCode !== undefined ? `Exited (${exitCode})` : 'Exited');
    e.session.exitCode = exitCode;
    e.session.lastStatusChangeAt = Date.now();
    e.session.lastActivityAt = Date.now();
    e.detector = undefined;
    e.log.close();
    this.opts.tmux?.removeRaw(e.session.id);
    this.emitSession(e);
  }

  private onDetectorChange(e: Entry, status: SessionStatus, reason?: string): void {
    if (e.ended || this.disposed) return;
    const prev = e.session.status;
    // An external session has no process we can observe: its SessionEnd hook is the only end signal.
    if (status === 'ended' && e.session.origin === 'external') {
      this.markEnded(e, undefined, 'Session ended');
      return;
    }
    // A tool-level SessionEnd (e.g. /clear) does not mean the process is gone; the backend reports real exits.
    if (status === 'ended') {
      status = 'idle';
      reason = reason ?? 'Session ended';
    }
    if (prev === status && e.session.statusReason === reason) return;
    e.session.status = status;
    e.session.statusReason = reason;
    if (prev !== status) e.session.lastStatusChangeAt = Date.now();
    if ((status === 'needs_input' || status === 'idle') && prev !== status && !this.isFocused(e.session.id)) {
      e.session.unread = true;
    } else if (status === 'working') {
      e.session.unread = false;
    }
    this.emitSession(e);
  }

  private tick(): void {
    if (this.disposed) return;
    const now = Date.now();
    for (const e of this.entries.values()) {
      if (e.ended) continue;
      try {
        // external sessions give us hooks only; the detector's silence timers would mark long tool calls idle
        if (e.session.origin !== 'external') e.detector?.tick(now);
      } catch (err) {
        console.error('[manydeck] detector.tick failed:', errMsg(err));
      }
      if (e.log.hasPartial() && now - e.lastDataAt > 1000) e.log.flushPartial();
    }
  }

  // ---------- hooks ----------

  hook(ev: HookEvent): boolean {
    const e = (ev.sessionId ? this.entries.get(ev.sessionId) : undefined) ?? this.externalEntry(ev);
    if (!e) return false;
    const p = ev.payload ?? {};
    let changed = false;
    if (typeof p.session_id === 'string' && p.session_id && e.session.toolSessionId !== p.session_id) {
      e.session.toolSessionId = p.session_id;
      changed = true;
      // the registry scan may have listed this session as external before its first hook told us it is ours
      if (e.session.origin !== 'external') this.dropExternal(p.session_id);
      if (!e.ended) this.dropEnded(e);
    }
    if (typeof p.transcript_path === 'string' && p.transcript_path && e.session.transcriptPath !== p.transcript_path) {
      e.session.transcriptPath = p.transcript_path;
      changed = true;
      for (const sub of this.chatSubs.get(e.session.id)?.values() ?? []) {
        sub.line = 0;
        sub.needsReset = true;
      }
    }
    if (!e.ended) {
      try {
        e.detector?.onHook(ev);
      } catch (err) {
        console.error('[manydeck] detector.onHook failed:', errMsg(err));
      }
    }
    if (changed) this.emitSession(e);
    return true;
  }

  /**
   * A hook from a Claude session manydeck did not start: find or create its watch-only entry, keyed by the
   * Claude session id. An ended entry comes back to life on new activity (e.g. after a server restart).
   */
  private externalEntry(ev: HookEvent): Entry | undefined {
    const p = ev.payload ?? {};
    const toolSessionId = typeof p.session_id === 'string' ? p.session_id : '';
    const transcriptPath = typeof p.transcript_path === 'string' ? p.transcript_path : '';
    if (!toolSessionId || !transcriptPath) return undefined;
    const ending = ev.event === 'SessionEnd';
    if (this.dismissed[toolSessionId]) {
      if (ending) {
        delete this.dismissed[toolSessionId];
        this.persist();
      }
      return undefined;
    }
    for (const e of this.entries.values()) {
      if (e.session.origin !== 'external' || e.session.toolSessionId !== toolSessionId) continue;
      if (e.ended && !ending) {
        e.ended = false;
        e.session.status = 'starting';
        e.session.statusReason = undefined;
        e.session.lastStatusChangeAt = Date.now();
        e.detector = this.newDetector(e);
        this.emitSession(e);
      }
      return e;
    }
    if (ending) return undefined;
    const cwd = typeof p.cwd === 'string' ? p.cwd : '';
    return this.addExternal(this.opts.profileForTranscript?.(transcriptPath)?.id ?? '', cwd, basename(cwd));
  }

  private addExternal(profileId: string, cwd: string, title: string): Entry {
    let id = `x${shortId()}`;
    while (this.entries.has(id)) id = `x${shortId()}`;
    const now = Date.now();
    const session: Session = {
      id,
      profileId,
      title: title || 'External session',
      cwd,
      status: 'starting',
      backend: 'none',
      origin: 'external',
      createdAt: now,
      lastActivityAt: now,
      lastStatusChangeAt: now,
    };
    const entry = this.makeEntry(session, undefined, undefined, false);
    entry.detector = this.newDetector(entry);
    this.entries.set(id, entry);
    return entry;
  }

  private followExternal(e: Entry, info: ExternalInfo): void {
    if (info.transcriptPath && e.session.transcriptPath !== info.transcriptPath) {
      e.session.transcriptPath = info.transcriptPath;
      e.session.toolSessionId = info.toolSessionId;
      for (const sub of this.chatSubs.get(e.session.id)?.values() ?? []) {
        sub.line = 0;
        sub.needsReset = true;
      }
      this.emitSession(e);
    }
    if (info.busy !== undefined) this.onDetectorChange(e, info.busy ? 'working' : 'idle', info.busy ? 'Working' : 'Finished');
  }

  private dropExternal(toolSessionId: string): void {
    for (const e of [...this.entries.values()]) {
      if (e.session.origin !== 'external' || e.session.toolSessionId !== toolSessionId) continue;
      this.forget(e);
    }
  }

  /**
   * Sync watch-only sessions with Claude Code's registry of running processes, so idle sessions are listed
   * without waiting for their next hook, and sessions whose terminal was closed are ended.
   */
  async pollExternal(): Promise<void> {
    if (!this.opts.listExternal || this.externalPolling || this.disposed) return;
    this.externalPolling = true;
    try {
      const infos = await this.opts.listExternal();
      const running = new Set(infos.map((i) => i.key));
      for (const [key, d] of Object.entries(this.dismissed)) {
        if (running.has(key)) d.listed = true;
        else if (d.listed) delete this.dismissed[key]; // that run is over: a new one shows again
      }
      for (const info of infos) {
        if (this.dismissed[info.key]) continue;
        const known = [...this.entries.values()].filter(
          (e) => e.extKey === info.key || (!!info.toolSessionId && e.session.toolSessionId === info.toolSessionId),
        );
        const mine = known.find((e) => e.session.origin === 'external');
        if (mine) {
          mine.extKey = info.key;
          this.inRegistry.add(mine.session.id);
          // tools without hooks: this scan is the only status source, so keep following it
          if (!mine.ended && info.pollStatus) this.followExternal(mine, info);
        }
        if (known.some((e) => !e.ended)) continue;
        if (known.length && !mine) continue; // an ended manydeck session: its record is enough
        // a session manydeck just started in that folder whose first hook has not told us its id yet
        const unidentified = (x: Entry): boolean =>
          !x.ended && x.session.origin !== 'external' && !x.session.toolSessionId && x.session.profileId === info.profileId && x.session.cwd === info.cwd;
        if ([...this.entries.values()].some(unidentified)) continue;
        const e = mine ?? this.addExternal(info.profileId, info.cwd, info.name ?? basename(info.cwd));
        e.ended = false;
        e.detector ??= this.newDetector(e);
        e.extKey = info.key;
        e.session.toolSessionId = info.toolSessionId;
        e.session.transcriptPath = info.transcriptPath;
        e.session.status = info.busy ? 'working' : 'idle';
        e.session.statusReason = info.busy === undefined ? 'Running in your own terminal' : info.busy ? 'Working' : 'Idle';
        e.session.lastStatusChangeAt = Date.now();
        this.inRegistry.add(e.session.id);
        this.emitSession(e);
      }
      for (const e of [...this.entries.values()]) {
        if (e.ended || e.session.origin !== 'external' || !this.inRegistry.has(e.session.id)) continue;
        if (running.has(e.extKey ?? '')) continue;
        if (e.session.toolSessionId) this.markEnded(e, undefined, 'Session ended');
        else void this.kill(e.session.id, true); // process-only entry: no transcript, nothing worth keeping
      }
    } catch (err) {
      console.error('[manydeck] external session scan failed:', errMsg(err));
    } finally {
      this.externalPolling = false;
    }
  }

  // ---------- chat ----------

  async chat(id: string, after = 0): Promise<{ messages: ChatMessage[]; nextLine: number }> {
    const e = this.mustGet(id);
    if (!e.session.transcriptPath) return { messages: [], nextLine: 0 };
    return readTranscript(e.session.transcriptPath, after);
  }

  async chatSubscribe(clientId: string, sessionId: string): Promise<void> {
    const e = this.entries.get(sessionId);
    if (!e) return;
    let subs = this.chatSubs.get(sessionId);
    if (!subs) this.chatSubs.set(sessionId, (subs = new Map()));
    const sub: ChatSub = { line: 0, needsReset: false };
    subs.set(clientId, sub);
    if (e.session.transcriptPath) {
      try {
        const r = await readTranscript(e.session.transcriptPath, 0);
        sub.line = r.nextLine;
        this.emit('chat', clientId, sessionId, r.messages, true);
      } catch (err) {
        console.error('[manydeck] chat read failed:', errMsg(err));
      }
    }
  }

  chatUnsubscribe(clientId: string, sessionId: string): void {
    this.chatSubs.get(sessionId)?.delete(clientId);
  }

  private async pollChat(): Promise<void> {
    if (this.chatPolling || this.disposed) return;
    this.chatPolling = true;
    try {
      for (const [sessionId, subs] of this.chatSubs) {
        const e = this.entries.get(sessionId);
        const path = e?.session.transcriptPath;
        if (!e || !path || subs.size === 0) continue;
        for (const [clientId, sub] of [...subs]) {
          try {
            const r = await readTranscript(path, sub.needsReset ? 0 : sub.line);
            const reset = sub.needsReset;
            if (r.messages.length || reset) {
              this.emit('chat', clientId, sessionId, r.messages, reset);
            }
            sub.line = r.nextLine;
            sub.needsReset = false;
          } catch {
            /* transcript may not exist yet */
          }
        }
      }
    } finally {
      this.chatPolling = false;
    }
  }

  /** Model, effort and context usage from each live session's transcript, re-read when the file changes. */
  async pollMeta(): Promise<void> {
    if (this.disposed) return;
    for (const e of [...this.entries.values()]) {
      const file = e.session.transcriptPath;
      if (e.ended || !file) continue;
      let mtime: number;
      try {
        mtime = statSync(file).mtimeMs;
      } catch {
        continue; // not written yet
      }
      if (this.metaSeen.get(e.session.id) === mtime) continue;
      this.metaSeen.set(e.session.id, mtime);
      try {
        const m = await readTranscriptMeta(file);
        const s = e.session;
        let window = m.contextWindow;
        let estimated = false;
        if (window === undefined && m.contextTokens !== undefined) {
          // Claude Code: 200k unless the profile asks for the 1M window or usage already went past 200k
          window = this.opts.claudeContextWindow?.(s.profileId) ?? (m.contextTokens > 200_000 ? 1_000_000 : 200_000);
          estimated = true;
        }
        const next = { model: m.model, effort: m.effort, contextTokens: m.contextTokens, contextWindow: window, contextWindowEstimated: estimated || undefined };
        if ((Object.keys(next) as (keyof typeof next)[]).every((k) => s[k] === next[k])) continue;
        Object.assign(s, next);
        this.emitSession(e);
      } catch (err) {
        console.warn('[manydeck] could not read transcript details:', errMsg(err));
      }
    }
  }

  // ---------- logs & search ----------

  logTail(id: string, tail = 500): { lines: string[]; startLine: number } {
    const e = this.mustGet(id);
    e.log.flush();
    const all = readLogLines(e.log.file);
    const lines = tail > 0 ? all.slice(-tail) : all;
    return { lines, startLine: all.length - lines.length + 1 };
  }

  search(q: string, max = 200): SearchHit[] {
    const needle = q.toLowerCase();
    if (!needle) return [];
    const hits: SearchHit[] = [];
    const entries = [...this.entries.values()].sort((a, b) => b.session.lastActivityAt - a.session.lastActivityAt);
    for (const e of entries) {
      e.log.flush();
      const lines = readLogLines(e.log.file);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          hits.push({ sessionId: e.session.id, line: i + 1, text: lines[i]! });
          if (hits.length >= max) return hits;
        }
      }
    }
    return hits;
  }
}

