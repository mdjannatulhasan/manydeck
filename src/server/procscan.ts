// Finds agent CLIs that are running outside manydeck by looking at the process table, for tools that have no
// hooks or session registry (everything except Claude Code). Such sessions are listed as watch-only.
import { execFile } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { errMsg } from './util.js';

export interface ProcRow {
  pid: number;
  ppid: number;
  /** controlling terminal; undefined when the platform cannot tell (Windows) */
  tty?: string;
  args: string;
}

export interface ToolProcess {
  pid: number;
  tool: string;
  cwd: string;
}

const RUNTIMES = new Set(['node', 'bun', 'deno', 'python', 'python3']);
/** first arguments that mean "not an interactive session" (servers, one-shot commands) */
const NON_INTERACTIVE = new Set(['app-server', 'mcp', 'mcp-server', 'exec', 'serve', 'login', 'logout', 'completion', 'update']);

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Split a command line into words, honouring double quotes (enough for the first few words). */
function words(args: string): string[] {
  return (args.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, ''));
}

function baseName(word: string): string {
  return (word.split(/[\\/]/).pop() ?? '').replace(/\.(exe|cmd|bat|ps1|js|mjs|cjs)$/i, '').toLowerCase();
}

/**
 * Pure selection step: which rows are an interactive session of one of `tools`. A wrapper and the binary it
 * starts count once (the outermost), and anything started by manydeck itself (a descendant of `ownPid`) is skipped.
 */
export function pickToolProcesses(rows: ProcRow[], tools: string[], ownPid: number): { pid: number; tool: string }[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const toolOf = (r: ProcRow): string | undefined => {
    if (r.tty !== undefined && /^\?*$/.test(r.tty)) return undefined; // no terminal: a daemon
    const w = words(r.args);
    const first = baseName(w[0] ?? '');
    const at = tools.includes(first) ? 0 : RUNTIMES.has(first) && tools.includes(baseName(w[1] ?? '')) ? 1 : -1;
    if (at < 0 || NON_INTERACTIVE.has(w[at + 1] ?? '')) return undefined;
    return baseName(w[at]!);
  };
  const descendsFrom = (r: ProcRow, test: (p: ProcRow) => boolean): boolean => {
    const seen = new Set<number>();
    for (let p = byPid.get(r.ppid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
      if (test(p)) return true;
      seen.add(p.pid);
    }
    return false;
  };
  const out: { pid: number; tool: string }[] = [];
  for (const r of rows) {
    const tool = toolOf(r);
    if (!tool) continue;
    if (descendsFrom(r, (p) => p.pid === ownPid || toolOf(p) === tool)) continue;
    out.push({ pid: r.pid, tool });
  }
  return out;
}

async function processTable(): Promise<ProcRow[]> {
  if (process.platform === 'win32') {
    const json = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
    ]);
    const list = JSON.parse(json) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    return (Array.isArray(list) ? list : [list]).filter((p) => p.CommandLine).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, args: p.CommandLine! }));
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,tty=,args=']);
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), tty: m[3]!, args: m[4]! });
  }
  return rows;
}

/** Details that need one extra lookup per process; looked up once per pid and cached by the scanner. */
async function inspect(pid: number): Promise<{ cwd: string; ours: boolean }> {
  if (process.platform === 'linux') {
    const env = await readFile(`/proc/${pid}/environ`, 'utf8').catch(() => '');
    const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => '');
    return { cwd, ours: env.split('\0').some((v) => v.startsWith('MANYDECK_SESSION_ID=')) };
  }
  if (process.platform === 'darwin') {
    const env = await run('ps', ['eww', '-o', 'command=', '-p', String(pid)]).catch(() => '');
    const lsof = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).catch(() => '');
    return { cwd: /^n(.*)$/m.exec(lsof)?.[1] ?? '', ours: /\sMANYDECK_SESSION_ID=/.test(env) };
  }
  return { cwd: '', ours: false }; // Windows: no cheap way to read another process's folder or environment
}

/** Returns a function that lists the interactive `tools` processes not started by manydeck. */
export function createProcScanner(tools: string[]): () => Promise<ToolProcess[]> {
  const cache = new Map<number, { cwd: string; ours: boolean }>();
  let failed = false;
  // starting PowerShell is slow, so on Windows the table is read at most every 10 s
  const minGapMs = process.platform === 'win32' ? 10000 : 0;
  let last: { at: number; result: ToolProcess[] } | undefined;
  return async () => {
    if (last && Date.now() - last.at < minGapMs) return last.result;
    let picked: { pid: number; tool: string }[];
    try {
      picked = pickToolProcesses(await processTable(), tools, process.pid);
      failed = false;
    } catch (e) {
      if (!failed) console.warn('[manydeck] process scan unavailable:', errMsg(e));
      failed = true;
      return [];
    }
    const alive = new Set(picked.map((p) => p.pid));
    for (const pid of cache.keys()) if (!alive.has(pid)) cache.delete(pid);
    const out: ToolProcess[] = [];
    for (const p of picked) {
      let info = cache.get(p.pid);
      if (!info) cache.set(p.pid, (info = await inspect(p.pid)));
      if (!info.ours) out.push({ pid: p.pid, tool: p.tool, cwd: info.cwd });
    }
    last = { at: Date.now(), result: out };
    return out;
  };
}
