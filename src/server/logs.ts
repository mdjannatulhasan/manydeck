import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripAnsi } from '../core/index.js';

const MAX_LOG_BYTES = 50 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

// "Move the cursor to column 1 of row N": Windows (ConPTY) starts a new line this way instead of sending a
// newline, so without this every line of a Windows session would be glued to the previous one.
// eslint-disable-next-line no-control-regex
const CURSOR_TO_LINE_START = /\x1b\[\d+(?:;1)?H/g;

export function rawPath(logsDir: string, sessionId: string): string {
  return join(logsDir, `${sessionId}.raw`);
}

export function logPath(logsDir: string, sessionId: string): string {
  return join(logsDir, `${sessionId}.log`);
}

/** Collapse carriage-return redraws and strip control characters from one terminal line. */
function cleanLine(raw: string): string {
  let s = raw.replace(/\r+$/, '');
  if (s.includes('\r')) {
    const parts = s.split('\r').filter((p) => p.length > 0);
    s = parts.length ? parts[parts.length - 1]! : '';
  }
  return s.replace(CTRL, '').replace(/\s+$/, '');
}

/** ANSI-stripped, line-buffered per-session log. Writes are batched; call flush() before reading. */
export class SessionLog {
  private partial = '';
  private pending: string[] = [];
  private bytes = 0;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
    try {
      this.bytes = existsSync(file) ? statSync(file).size : 0;
    } catch {
      this.bytes = 0;
    }
  }

  write(chunk: string): void {
    if (this.closed) return;
    const text = stripAnsi(chunk.replace(CURSOR_TO_LINE_START, '\n')).replace(/\r\n/g, '\n');
    const combined = this.partial + text;
    const parts = combined.split('\n');
    this.partial = parts.pop() ?? '';
    // very long unterminated line: cut it so memory stays bounded
    if (this.partial.length > 20000) {
      parts.push(this.partial);
      this.partial = '';
    }
    for (const p of parts) this.pending.push(cleanLine(p));
    this.arm();
  }

  /** Emit the unterminated line (e.g. a prompt) as its own line. */
  flushPartial(): void {
    const line = cleanLine(this.partial);
    this.partial = '';
    if (line.length) this.pending.push(line);
    this.flush();
  }

  hasPartial(): boolean {
    return this.partial.length > 0;
  }

  private arm(): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 150);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.pending.length) return;
    const data = this.pending.join('\n') + '\n';
    this.pending = [];
    if (this.bytes + data.length > MAX_LOG_BYTES) return;
    try {
      appendFileSync(this.file, data);
      this.bytes += data.length;
    } catch {
      /* logging must never break a session */
    }
  }

  close(): void {
    if (this.closed) return;
    this.flushPartial();
    this.closed = true;
  }
}

export function readLogLines(file: string): string[] {
  try {
    const txt = readFileSync(file, 'utf8');
    const lines = txt.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  } catch {
    return [];
  }
}

export function removeLog(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* ignore */
  }
}
