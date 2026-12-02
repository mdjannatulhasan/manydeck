import * as nodePty from '@lydell/node-pty';
import type { IPty } from '@lydell/node-pty';
import { buildSpawn, cleanEnv, sleep } from '../util.js';
import {
  PASTE_ENTER_DELAY_MS,
  type BackendCreateSpec,
  type BackendSessionInfo,
  type DataListener,
  type ExitListener,
  type SessionBackend,
} from './backend.js';

const RING_BYTES = 200 * 1024;

interface PtyEntry {
  proc: IPty;
  buf: string;
  wrapped: boolean;
  exited: boolean;
  /** the program switched bracketed-paste mode (DECSET 2004) on */
  bracketed: boolean;
}

export class PtyBackend implements SessionBackend {
  readonly kind = 'pty' as const;
  private sessions = new Map<string, PtyEntry>();
  private dataCbs: DataListener[] = [];
  private rawCbs: DataListener[] = [];
  private exitCbs: ExitListener[] = [];

  async create(spec: BackendCreateSpec): Promise<void> {
    const env = cleanEnv({
      ...process.env,
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      ...spec.env,
    });
    const plan = buildSpawn(spec.command, spec.args, { env, cwd: spec.cwd });
    const proc = nodePty.spawn(plan.file, plan.args, {
      name: 'xterm-256color',
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env,
    });
    const entry: PtyEntry = { proc, buf: '', wrapped: false, exited: false, bracketed: false };
    this.sessions.set(spec.id, entry);
    proc.onData((data) => {
      const on = data.lastIndexOf('\x1b[?2004h');
      const off = data.lastIndexOf('\x1b[?2004l');
      if (on >= 0 || off >= 0) entry.bracketed = on > off;
      entry.buf += data;
      if (entry.buf.length > RING_BYTES) {
        entry.buf = entry.buf.slice(entry.buf.length - RING_BYTES);
        entry.wrapped = true;
      }
      for (const cb of this.rawCbs) cb(spec.id, data);
      for (const cb of this.dataCbs) cb(spec.id, data);
    });
    proc.onExit(({ exitCode }) => {
      entry.exited = true;
      for (const cb of this.exitCbs) cb(spec.id, exitCode);
    });
  }

  async list(): Promise<BackendSessionInfo[]> {
    return [];
  }

  async startStream(): Promise<void> {
    /* pty output is always streamed */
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

  private live(id: string): PtyEntry {
    const e = this.sessions.get(id);
    if (!e || e.exited) throw new Error(`pty session ${id} is not running`);
    return e;
  }

  write(id: string, data: string): void {
    this.live(id).proc.write(data);
  }

  async paste(id: string, text: string, submit: boolean): Promise<void> {
    const e = this.live(id);
    // like tmux paste-buffer -p: only wrap when the program asked for bracketed paste, else it would see the markers as keys
    if (text !== '') e.proc.write(e.bracketed ? `\x1b[200~${text}\x1b[201~` : text);
    if (submit) {
      await sleep(PASTE_ENTER_DELAY_MS);
      this.live(id).proc.write('\r');
    }
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    const e = this.sessions.get(id);
    if (!e || e.exited) return;
    try {
      e.proc.resize(Math.max(2, Math.floor(cols)), Math.max(2, Math.floor(rows)));
    } catch {
      /* ignore resize races with exit */
    }
  }

  async snapshot(id: string): Promise<string> {
    const e = this.sessions.get(id);
    if (!e) return '';
    let b = e.buf;
    if (e.wrapped) {
      const nl = b.indexOf('\n');
      b = '\x1b[0m' + (nl >= 0 ? b.slice(nl + 1) : b);
    }
    return b;
  }

  async kill(id: string): Promise<void> {
    const e = this.sessions.get(id);
    if (!e || e.exited) return;
    try {
      e.proc.kill();
    } catch {
      /* already gone */
    }
  }

  async dispose(): Promise<void> {
    for (const [, e] of this.sessions) {
      if (!e.exited) {
        try {
          e.proc.kill();
        } catch {
          /* ignore */
        }
      }
    }
  }
}
