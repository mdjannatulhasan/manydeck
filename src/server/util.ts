import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join, isAbsolute, resolve } from 'node:path';

export function resolveMdHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.MANYDECK_HOME && env.MANYDECK_HOME.trim() ? env.MANYDECK_HOME : join(homedir(), '.manydeck');
}

/**
 * The branch checked out in the git repository holding `dir` (a short commit id when detached), read straight from
 * HEAD so it is cheap enough to check every second. A linked worktree's `.git` is a file naming its own git folder.
 */
export function gitBranch(dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const dotGit = join(d, '.git');
    try {
      const gitDir = statSync(dotGit).isDirectory() ? dotGit : resolve(d, /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim() ?? '');
      const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
      return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? head.slice(0, 7);
    } catch {
      /* no repository here: look in the parent folder */
    }
    if (dirname(d) === d) return undefined;
  }
}

export function userHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.MANYDECK_FAKE_HOME && env.MANYDECK_FAKE_HOME.trim() ? env.MANYDECK_FAKE_HOME : homedir();
}

/**
 * Environment used for profile discovery. With MANYDECK_FAKE_HOME (dev/test runs) the config-dir variables
 * inherited from the calling shell are dropped: they point at the real profile, and hooks would be installed there.
 */
export function discoveryEnvFor(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!(env.MANYDECK_FAKE_HOME && env.MANYDECK_FAKE_HOME.trim())) return env;
  const { CLAUDE_CONFIG_DIR: _c, CODEX_HOME: _x, GEMINI_CLI_HOME: _g, ...rest } = env;
  return rest;
}

export interface MdPaths {
  root: string;
  config: string;
  server: string;
  state: string;
  hook: string;
  logs: string;
}

export function mdPaths(root: string): MdPaths {
  return {
    root,
    config: join(root, 'config.json'),
    server: join(root, 'server.json'),
    state: join(root, 'state.json'),
    hook: join(root, 'hook.cjs'),
    logs: join(root, 'logs'),
  };
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('hex');
}

export function shortId(): string {
  return randomBytes(3).toString('hex'); // 6 hex chars, safe for tmux session names
}

export function tokenEquals(a: string | undefined | null, b: string): boolean {
  if (typeof a !== 'string') return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function slugify(s: string): string {
  const out = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return out || 'profile';
}

export const PALETTE = ['#6aa9ff', '#ff8a65', '#7bd88f', '#c792ea', '#ffd166', '#4dd0e1', '#f06292', '#a1887f'];

export function colorFor(key: string): string {
  const h = createHash('sha1').update(key).digest();
  return PALETTE[h[0]! % PALETTE.length]!;
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutable(p: string, platform: NodeJS.Platform): boolean {
  if (!isFile(p)) return false;
  if (platform === 'win32') return true;
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command to an absolute path via PATH (and PATHEXT on Windows). Returns undefined when not found. */
export function resolveCommand(
  command: string,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; cwd?: string } = {},
): string | undefined {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const pathKey = platform === 'win32' ? Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH' : 'PATH';
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? env.Pathext ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : [''];
  const hasExt = platform === 'win32' && extname(command) !== '';
  const candidatesFor = (base: string): string[] => {
    if (platform !== 'win32') return [base];
    return hasExt ? [base, ...exts.map((e) => base + e)] : [...exts.map((e) => base + e), base];
  };
  if (isAbsolute(command) || command.includes('/') || (platform === 'win32' && command.includes('\\'))) {
    const abs = isAbsolute(command) ? command : join(opts.cwd ?? process.cwd(), command);
    for (const c of candidatesFor(abs)) if (isExecutable(c, platform)) return c;
    return undefined;
  }
  const dirs = (env[pathKey] ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const c of candidatesFor(join(d, command))) if (isExecutable(c, platform)) return c;
  }
  return undefined;
}

function winQuote(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^%()]/.test(arg)) return arg;
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

export interface SpawnPlan {
  file: string;
  args: string[] | string;
}

/**
 * Decide how to launch a command in a PTY. On Windows .cmd/.bat go through cmd.exe /c and .ps1 through
 * PowerShell; elsewhere the resolved file is executed directly.
 */
export function buildSpawn(
  command: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; cwd?: string } = {},
): SpawnPlan {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const resolved = resolveCommand(command, { env, platform, cwd: opts.cwd }) ?? command;
  if (platform !== 'win32') return { file: resolved, args };
  const ext = extname(resolved).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') {
    const line = [resolved, ...args].map(winQuote).join(' ');
    return { file: env.ComSpec || env.COMSPEC || 'cmd.exe', args: `/d /s /c "${line}"` };
  }
  if (ext === '.ps1') {
    return {
      file: 'powershell.exe',
      args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, ...args],
    };
  }
  return { file: resolved, args };
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Remove undefined values so the object is a valid process env. */
export function cleanEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
