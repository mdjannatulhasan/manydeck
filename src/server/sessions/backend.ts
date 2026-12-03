export interface BackendCreateSpec {
  id: string;
  profileId: string;
  title: string;
  cwd: string;
  origin: 'dashboard' | 'terminal';
  command: string;
  args: string[];
  env: Record<string, string>; // full extra env (profile env + MANYDECK_SESSION_ID)
  cols: number;
  rows: number;
}

/** A session that already exists in the backend (tmux) and can be adopted. */
export interface BackendSessionInfo {
  id: string;
  profileId: string;
  title: string;
  cwd: string;
  origin: 'dashboard' | 'terminal';
  createdAt: number;
}

export type DataListener = (id: string, data: string) => void;
/** `output`: the program's last screen, when it failed before its output reached the log. */
export type ExitListener = (id: string, exitCode?: number, output?: string) => void;

export interface SessionBackend {
  readonly kind: 'tmux' | 'pty';
  create(spec: BackendCreateSpec): Promise<void>;
  /** Sessions that exist right now and were created by manydeck (tmux: `md-*`; pty: none). */
  list(): Promise<BackendSessionInfo[]>;
  /** Start streaming output for a session (idempotent). tmux: spawns the attach client and the raw-output tail. */
  startStream(id: string, cols?: number, rows?: number, opts?: { rawOffset?: number }): Promise<void>;
  /** Display stream for terminals (tmux: what the attach client renders; pty: raw output). */
  onData(cb: DataListener): void;
  /** Raw program output, each byte exactly once. Used for logs and status detection (tmux: pipe-pane tail). */
  onRaw(cb: DataListener): void;
  /** Consumed offsets into raw output files (tmux only), persisted so output while the server is down is not lost. */
  rawOffsets?(): Record<string, number>;
  onExit(cb: ExitListener): void;
  /** Raw keystrokes. */
  write(id: string, data: string): void;
  paste(id: string, text: string, submit: boolean): Promise<void>;
  resize(id: string, cols: number, rows: number): Promise<void>;
  /** Screen + scrollback as an escape-sequence string ready to write into xterm. */
  snapshot(id: string): Promise<string>;
  kill(id: string): Promise<void>;
  setTitle?(id: string, title: string): Promise<void>;
  dispose(): Promise<void>;
}

export const PASTE_ENTER_DELAY_MS = 80;
