import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, statSync, truncateSync, unlinkSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { rawPath } from '../logs.js';
import * as nodePty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';
import { cleanEnv, resolveCommand, sleep } from '../util.js';
import {
  PASTE_ENTER_DELAY_MS,
  type BackendCreateSpec,
  type BackendSessionInfo,
  type DataListener,
  type ExitListener,
  type SessionBackend,
} from './backend.js';

export const DEFAULT_TMUX_SOCKET = 'manydeck';
const SESSION_PREFIX = 'md-';
const SEP = '<|>'; // tmux replaces control characters in -F output, so tabs are not usable
const HISTORY_LIMIT = 100000;
const SNAPSHOT_HISTORY = 5000;

export interface TmuxResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function tmuxSocketName(env: NodeJS.ProcessEnv = process.env): string {
  return env.MANYDECK_TMUX_SOCKET && env.MANYDECK_TMUX_SOCKET.trim() ? env.MANYDECK_TMUX_SOCKET : DEFAULT_TMUX_SOCKET;
}

function tmuxEnv(): Record<string, string> {
  const env = cleanEnv(process.env as Record<string, string | undefined>);
  delete env.TMUX; // allow attaching/commanding from inside another tmux
  delete env.TMUX_PANE;
  return env;
}

export function runTmux(socket: string, args: string[], input?: string): Promise<TmuxResult> {
  return new Promise((resolve) => {
    let child;
    try {
      // tmux treats an argument ending in ";" as a command separator; escape user-supplied ones
      const safe = args.map((a) => (a !== ';' && a.endsWith(';') && !a.endsWith('\\;') ? a.slice(0, -1) + '\\;' : a));
      child = spawn('tmux', ['-L', socket, ...safe], { env: tmuxEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: String(e) });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e) => resolve({ code: -1, stdout, stderr: stderr + String(e) }));
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.on('error', () => {
      /* tmux may exit before reading stdin */
    });
    child.stdin.end(input ?? '');
  });
}

export async function tmuxAvailable(): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const probe = await new Promise<boolean>((resolve) => {
    try {
      const c = spawn('tmux', ['-V'], { stdio: 'ignore' });
      c.on('error', () => resolve(false));
      c.on('close', (code) => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
  return probe;
}

const target = (id: string): string => `=${SESSION_PREFIX}${id}:`; // exact session match, current window/pane
const sanitize = (s: string): string => s.replace(/[\r\n\t]+/g, ' ');

interface RawTail {
  file: string;
  offset: number;
  decoder: StringDecoder;
  timer: NodeJS.Timeout;
}

const RAW_ROTATE_BYTES = 20 * 1024 * 1024;
const RAW_CHUNK = 1024 * 1024;

interface StreamEntry {
  proc: IPty;
  closing: boolean;
  retries: number;
}

export class TmuxBackend implements SessionBackend {
  readonly kind = 'tmux' as const;
  private dataCbs: DataListener[] = [];
  private rawCbs: DataListener[] = [];
  private tails = new Map<string, RawTail>();
  private exitCbs: ExitListener[] = [];
  private streams = new Map<string, StreamEntry>();
  private sizes = new Map<string, { cols: number; rows: number }>();
  private exited = new Set<string>();
  private disposed = false;

  /** @param rawDir directory for pipe-pane raw output files; without it logs fall back to the attach stream. */
  constructor(
    readonly socket: string = tmuxSocketName(),
    private readonly rawDir?: string,
  ) {}

  private pipeCommand(id: string): string | undefined {
    if (!this.rawDir) return undefined;
    const file = rawPath(this.rawDir, id).replace(/'/g, `'\\''`);
    return `cat >> '${file}'`;
  }

  private t(args: string[], input?: string): Promise<TmuxResult> {
    return runTmux(this.socket, args, input);
  }

  private emitExit(id: string, code?: number, output?: string): void {
    if (this.exited.has(id)) return;
    this.exited.add(id);
    const s = this.streams.get(id);
    if (s) s.closing = true;
    this.streams.delete(id);
    this.drainRaw(id);
    this.stopTail(id);
    for (const cb of this.exitCbs) cb(id, code, output);
  }

  // ----- raw output tail (pipe-pane) -----

  private startTail(id: string, offset: number): void {
    if (this.tails.has(id) || !this.rawDir) return;
    const file = rawPath(this.rawDir, id);
    const tail: RawTail = { file, offset, decoder: new StringDecoder('utf8'), timer: undefined as unknown as NodeJS.Timeout };
    tail.timer = setInterval(() => this.drainRaw(id), 100);
    tail.timer.unref?.();
    this.tails.set(id, tail);
  }

  private stopTail(id: string): void {
    const t = this.tails.get(id);
    if (!t) return;
    clearInterval(t.timer);
    this.tails.delete(id);
  }

  /** Read any new bytes of the raw file (synchronously; chunks are small) and emit them. */
  private drainRaw(id: string): void {
    const t = this.tails.get(id);
    if (!t) return;
    let size: number;
    try {
      size = statSync(t.file).size;
    } catch {
      return;
    }
    if (size < t.offset) t.offset = 0; // truncated
    while (size > t.offset) {
      const len = Math.min(size - t.offset, RAW_CHUNK);
      const buf = Buffer.allocUnsafe(len);
      let n = 0;
      try {
        const fd = openSync(t.file, 'r');
        try {
          n = readSync(fd, buf, 0, len, t.offset);
        } finally {
          closeSync(fd);
        }
      } catch {
        return;
      }
      if (n <= 0) break;
      t.offset += n;
      const text = t.decoder.write(buf.subarray(0, n));
      if (text) for (const cb of [...this.rawCbs, ...this.dataCbs]) cb(id, text);
    }
    if (t.offset === size && size > RAW_ROTATE_BYTES) {
      try {
        truncateSync(t.file, 0);
        t.offset = 0;
      } catch {
        /* keep growing */
      }
    }
  }

  rawOffsets(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [id, t] of this.tails) out[id] = t.offset;
    return out;
  }

  /** Delete the raw output file of a finished/forgotten session. */
  removeRaw(id: string): void {
    this.stopTail(id);
    if (!this.rawDir) return;
    try {
      const f = rawPath(this.rawDir, id);
      if (existsSync(f)) unlinkSync(f);
    } catch {
      /* ignore */
    }
  }

  async create(spec: BackendCreateSpec): Promise<void> {
    this.exited.delete(spec.id);
    // Server-wide options first (applied before the pane exists so history-limit takes effect).
    await this.t([
      '-f', '/dev/null',
      'start-server', ';',
      'set-option', '-g', 'exit-empty', 'off', ';',
      'set-option', '-g', 'history-limit', String(HISTORY_LIMIT), ';',
      'set-option', '-g', 'escape-time', '0', ';',
      'set-option', '-g', 'mouse', 'off', ';',
      'set-option', '-g', 'status', 'off', ';',
      'set-option', '-g', 'window-size', 'latest', ';',
      'set-option', '-g', 'default-terminal', 'screen-256color',
    ]);
    await this.t(['set-option', '-ga', 'terminal-overrides', ',*:Tc']);
    // clients bigger than the window (a second attached terminal of another size) get blank, not dotted, filler; tmux >= 3.4 only
    await this.t(['set-option', '-g', 'fill-character', ' ']);

    const resolved = resolveCommand(spec.command, { env: { ...process.env, ...spec.env } }) ?? spec.command;
    const args = [
      'new-session', '-d',
      '-s', SESSION_PREFIX + spec.id,
      '-x', String(Math.max(2, spec.cols)),
      '-y', String(Math.max(2, spec.rows)),
      '-c', spec.cwd,
    ];
    const env: Record<string, string> = { ...spec.env };
    if (!env.PATH && process.env.PATH) env.PATH = process.env.PATH;
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`);
    args.push(resolved, ...spec.args);
    // Metadata is set in the same tmux command queue so a concurrent poll never sees a half-initialised session.
    const meta: Array<[string, string]> = [
      ['@md_profile', spec.profileId],
      ['@md_cwd', sanitize(spec.cwd)],
      ['@md_title', sanitize(spec.title)],
      ['@md_origin', spec.origin],
      ['@md_created', String(Date.now())],
    ];
    // A program that fails at once (a broken install, a conversation that cannot be resumed) would take its error
    // message with it: keep the dead pane until reapDead() has read it. Not for `manydeck run`, whose own terminal
    // is attached and shows the message itself.
    if (spec.origin === 'dashboard') args.push(';', 'set-option', '-t', `${SESSION_PREFIX}${spec.id}`, 'remain-on-exit', 'failed');
    const pipe = this.pipeCommand(spec.id);
    if (pipe) args.push(';', 'pipe-pane', '-t', `${SESSION_PREFIX}${spec.id}`, pipe);
    for (const [k, v] of meta) args.push(';', 'set-option', '-t', `${SESSION_PREFIX}${spec.id}`, k, v); // (exact name; '=' is not resolvable within the creating queue)
    const r = await this.t(args);
    // restore default exit behaviour once a session exists
    void this.t(['set-option', '-g', 'exit-empty', 'on']);
    if (r.code !== 0) throw new Error(`tmux new-session failed: ${r.stderr.trim() || r.stdout.trim() || r.code}`);
    this.sizes.set(spec.id, { cols: spec.cols, rows: spec.rows });
  }

  async list(): Promise<BackendSessionInfo[]> {
    const fmt = ['#{session_name}', '#{@md_profile}', '#{@md_cwd}', '#{@md_title}', '#{@md_origin}', '#{@md_created}', '#{session_created}'].join(SEP);
    const r = await this.t(['list-sessions', '-F', fmt]);
    if (r.code !== 0) return [];
    const out: BackendSessionInfo[] = [];
    for (const line of r.stdout.split('\n')) {
      if (!line.startsWith(SESSION_PREFIX)) continue;
      const [name, profileId, cwd, title, origin, createdMs, createdSec] = line.split(SEP);
      if (!name) continue;
      const id = name.slice(SESSION_PREFIX.length);
      const created = Number(createdMs) || (Number(createdSec) ? Number(createdSec) * 1000 : Date.now());
      out.push({
        id,
        profileId: profileId ?? '',
        cwd: cwd ?? '',
        title: title ?? id,
        origin: origin === 'terminal' ? 'terminal' : 'dashboard',
        createdAt: created,
      });
    }
    return out;
  }

  /** Ends sessions whose program failed (kept by remain-on-exit), with its exit status and last output. */
  async reapDead(skip: Set<string>): Promise<void> {
    const r = await this.t(['list-panes', '-a', '-F', ['#{session_name}', '#{pane_dead}', '#{pane_dead_status}'].join(SEP)]);
    if (r.code !== 0) return;
    for (const line of r.stdout.split('\n')) {
      const [name, dead, status] = line.split(SEP);
      if (!name?.startsWith(SESSION_PREFIX) || dead !== '1') continue;
      const id = name.slice(SESSION_PREFIX.length);
      if (skip.has(id)) continue;
      const cap = await this.t(['capture-pane', '-p', '-S', '-', '-t', target(id)]);
      const output = cap.code === 0 ? cap.stdout.replace(/\n*Pane is dead \(.*\)\s*$/, '').trimEnd() : '';
      this.emitExit(id, status ? Number(status) : undefined, output);
      await this.t(['kill-session', '-t', `=${name}`]);
    }
  }

  async hasSession(id: string): Promise<boolean> {
    const r = await this.t(['has-session', '-t', `=${SESSION_PREFIX}${id}`]);
    return r.code === 0;
  }

  async startStream(id: string, cols?: number, rows?: number, opts?: { rawOffset?: number }): Promise<void> {
    if (this.disposed || this.streams.has(id)) return;
    if (this.rawDir && !this.tails.has(id)) {
      const file = rawPath(this.rawDir, id);
      const pipe = this.pipeCommand(id)!;
      // keep the pipe created at birth (or by a previous server); open one only if the pane has none
      // (note: `pipe-pane -o` would *toggle* an existing pipe off, so query #{pane_pipe} instead)
      const has = await this.t(['display-message', '-p', '-t', target(id), '#{pane_pipe}']);
      if (has.code === 0 && has.stdout.trim() !== '1') await this.t(['pipe-pane', '-t', target(id), pipe]);
      let offset = opts?.rawOffset ?? 0;
      try {
        if (offset > statSync(file).size) offset = 0;
      } catch {
        offset = 0;
      }
      this.startTail(id, offset);
    }
    // Without a size from a visible terminal, attach at the window's current size: attaching at any other size
    // would resize the session (window-size is 'latest'), and programs like Claude Code redraw on every resize,
    // leaving duplicated and cut-off lines behind. This happens for every session when the server restarts.
    let size = this.sizes.get(id);
    if (!size) {
      const cur = await this.t(['display-message', '-p', '-t', target(id), '#{window_width} #{window_height}']);
      const [w, h] = cur.stdout.trim().split(' ').map(Number);
      size = cur.code === 0 && w! > 1 && h! > 1 ? { cols: w!, rows: h! } : { cols: cols ?? 120, rows: rows ?? 32 };
    }
    if (cols && rows) {
      size.cols = cols;
      size.rows = rows;
    }
    this.sizes.set(id, size);
    const env = tmuxEnv();
    env.TERM = 'xterm-256color';
    let proc: IPty;
    try {
      proc = nodePty.spawn('tmux', ['-L', this.socket, 'attach-session', '-t', `=${SESSION_PREFIX}${id}`], {
        name: 'xterm-256color',
        cols: size.cols,
        rows: size.rows,
        env,
      });
    } catch (e) {
      throw new Error(`cannot attach tmux client: ${e instanceof Error ? e.message : String(e)}`);
    }
    const entry: StreamEntry = { proc, closing: false, retries: this.streams.get(id)?.retries ?? 0 };
    this.streams.set(id, entry);
    proc.onData((data) => {
      // Terminals show the program's own output (the pipe-pane file), not this client's rendering: tmux redraws
      // the screen instead of scrolling it when much output arrives at once, so lines would never reach a
      // terminal's scrollback. The client's output only says that there is new output to read.
      if (this.rawDir) {
        this.drainRaw(id);
        setTimeout(() => this.drainRaw(id), 15); // the pipe's reader may not have written it yet
        return;
      }
      const clean = data.replace(/\x1b\[\?(?:1049|1047|47)[hl]/g, '');
      if (!clean) return;
      for (const cb of [...this.rawCbs, ...this.dataCbs]) cb(id, clean);
    });
    proc.onExit(() => {
      if (this.streams.get(id) === entry) this.streams.delete(id);
      if (entry.closing || this.disposed) return;
      void (async () => {
        const alive = await this.hasSession(id);
        if (!alive) {
          this.emitExit(id);
          return;
        }
        // client dropped but session is alive: re-attach (bounded)
        if (entry.retries < 5) {
          await sleep(300);
          if (!this.disposed && !this.streams.has(id)) {
            try {
              await this.startStream(id);
              const s = this.streams.get(id);
              if (s) s.retries = entry.retries + 1;
            } catch {
              /* next poll will deal with it */
            }
          }
        }
      })();
    });
  }

  onData(cb: DataListener): void {
    this.dataCbs.push(cb);
  }

  onRaw(cb: DataListener): void {
    this.rawCbs.push(cb);
  }

  onExit(cb: ExitListener): void {
    this.exitCbs.push(cb);
  }

  /** Called by the manager when polling noticed the session vanished. */
  notifyGone(id: string): void {
    this.emitExit(id);
  }

  write(id: string, data: string): void {
    const s = this.streams.get(id);
    if (!s) throw new Error(`no tmux stream for ${id}`);
    s.proc.write(data);
  }

  async paste(id: string, text: string, submit: boolean): Promise<void> {
    if (text === '') {
      if (submit) {
        const k = await this.t(['send-keys', '-t', target(id), 'Enter']);
        if (k.code !== 0) throw new Error(`tmux send-keys failed: ${k.stderr.trim()}`);
      }
      return;
    }
    const buf = `md-${id}`;
    const l = await this.t(['load-buffer', '-b', buf, '-'], text);
    if (l.code !== 0) throw new Error(`tmux load-buffer failed: ${l.stderr.trim()}`);
    const p = await this.t(['paste-buffer', '-p', '-d', '-b', buf, '-t', target(id)]);
    if (p.code !== 0) throw new Error(`tmux paste-buffer failed: ${p.stderr.trim()}`);
    if (submit) {
      await sleep(PASTE_ENTER_DELAY_MS);
      const k = await this.t(['send-keys', '-t', target(id), 'Enter']);
      if (k.code !== 0) throw new Error(`tmux send-keys failed: ${k.stderr.trim()}`);
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    cols = Math.max(2, Math.floor(cols));
    rows = Math.max(2, Math.floor(rows));
    this.sizes.set(id, { cols, rows });
    const s = this.streams.get(id);
    if (!s) return;
    try {
      s.proc.resize(cols, rows);
    } catch {
      /* ignore */
    }
  }

  /** The session's current size, as last set or attached. */
  size(id: string): { cols: number; rows: number } | undefined {
    const s = this.sizes.get(id);
    return s && { ...s };
  }

  /** Emit output written so far, e.g. before a snapshot, so it is not sent again after it. */
  flushOutput(id: string): void {
    this.drainRaw(id);
  }

  async snapshot(id: string): Promise<string> {
    const info = await this.t(['display-message', '-p', '-t', target(id),
      '#{cursor_x} #{cursor_y} #{pane_height} #{alternate_on} #{history_size} #{mouse_standard_flag} #{mouse_button_flag} #{mouse_any_flag} #{mouse_sgr_flag} #{cursor_flag}']);
    if (info.code !== 0) return '';
    const [cx, cy, ph, alt, hs, mStd, mBtn, mAny, mSgr, cursorOn] = info.stdout.trim().split(/\s+/).map((n) => Number(n));
    const height = ph || 24;
    const useAlt = alt === 1;
    // on the alternate screen the pane's grid is that screen (`-a` would capture the saved normal screen, blank for a
    // full-screen program); the terminal is switched to its alternate screen first, as the program did
    const cap = await this.t(
      useAlt
        ? ['capture-pane', '-p', '-e', '-t', target(id)]
        : ['capture-pane', '-p', '-e', '-S', `-${SNAPSHOT_HISTORY}`, '-t', target(id)],
    );
    if (cap.code !== 0) return '';
    let lines = cap.stdout.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const histCount = useAlt ? 0 : Math.min(hs ?? 0, lines.length);
    const hist = lines.slice(0, histCount);
    const vis = lines.slice(histCount);
    while (vis.length < height) vis.push('');
    if (vis.length > height) vis.splice(0, vis.length - height);
    lines = [...hist, ...vis];
    const body = lines.map((l) => l + '\x1b[0m').join('\r\n');
    const pos = `\x1b[${(cy ?? 0) + 1};${(cx ?? 0) + 1}H`;
    // the modes the program set earlier, which the output that follows relies on (mouse reports, cursor)
    const modes = (mStd ? '\x1b[?1000h' : '') + (mBtn ? '\x1b[?1002h' : '') + (mAny ? '\x1b[?1003h' : '') + (mSgr ? '\x1b[?1006h' : '') + (cursorOn === 0 ? '\x1b[?25l' : '');
    return (useAlt ? '\x1b[?1049h' : '') + '\x1b[0m\x1b[H\x1b[2J\x1b[3J' + body + pos + modes;
  }

  async kill(id: string): Promise<void> {
    await this.t(['kill-session', '-t', `=${SESSION_PREFIX}${id}`]);
    const s = this.streams.get(id);
    if (s) {
      s.closing = true;
      try {
        s.proc.kill();
      } catch {
        /* ignore */
      }
      this.streams.delete(id);
    }
    this.emitExit(id);
  }

  async setTitle(id: string, title: string): Promise<void> {
    // exact session name (ids are fixed length, so no prefix ambiguity); `=name` does not resolve for set-option
    const r = await this.t(['set-option', '-t', `${SESSION_PREFIX}${id}`, '@md_title', sanitize(title)]);
    if (r.code !== 0) throw new Error(`tmux set-option failed: ${r.stderr.trim()}`);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const [, s] of this.streams) {
      s.closing = true;
      try {
        s.proc.kill();
      } catch {
        /* ignore */
      }
    }
    this.streams.clear();
    for (const id of [...this.tails.keys()]) {
      this.drainRaw(id);
      this.stopTail(id);
    }
  }
}
