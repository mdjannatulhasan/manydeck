import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Profile, ProfileSource, ToolKind } from '../shared/types.js';
import { PALETTE, colorFor, isDirectory, pathExists, readTextIfExists, slugify, titleize } from './util.js';
import {
  KNOWN_TOOLS,
  analyzeBody,
  expandVars,
  lookupEnv,
  parseShellFile,
  shellKindForFile,
  type Invocation,
  type ParseCtx,
  type ShellDef,
  type ShellKind,
} from './shellparse.js';

export interface DiscoverOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

const TOOL_DISPLAY: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  aider: 'Aider',
  opencode: 'OpenCode',
  'cursor-agent': 'Cursor Agent',
};

/** env var that relocates a tool's config dir */
const CONFIG_ENV: Partial<Record<ToolKind, string>> = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };

const DEFAULT_DIR_NAME: Partial<Record<ToolKind, string>> = { claude: '.claude', codex: '.codex', gemini: '.gemini' };

const REAL_MARKERS: Partial<Record<ToolKind, string[]>> = {
  claude: ['settings.json', '.credentials.json', 'projects', '.claude.json', 'settings.local.json'],
  codex: ['auth.json', 'config.toml', 'sessions'],
  gemini: ['settings.json', 'oauth_creds.json', 'GEMINI.md', 'tmp'],
};

const SYSTEM_BIN_DIRS = new Set(['/bin', '/usr/bin', '/sbin', '/usr/sbin', '/usr/lib', '/usr/libexec']);

interface Ctx extends ParseCtx {
  platform: NodeJS.Platform;
}

function envGet(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  return lookupEnv(env as Record<string, string | undefined>, name, platform);
}

/** Absolute, normalised directory path; undefined when the value is not (yet) a usable absolute path. */
function normDir(raw: string, ctx: Ctx): string | undefined {
  let v = raw.trim();
  if (!v) return undefined;
  const isWinDrive = /^[A-Za-z]:[\\/]/.test(v);
  if (!isWinDrive && path.sep === '/' && (ctx.platform === 'win32' || v.includes('\\'))) v = v.replace(/\\/g, '/');
  if (/[$%]|\$\(|`/.test(v) && !isWinDrive) return undefined;
  const abs = isWinDrive && path.sep === '/' ? path.win32.normalize(v) : path.isAbsolute(v) ? path.resolve(v) : undefined;
  if (!abs) return undefined;
  return abs.length > 1 ? abs.replace(/[\\/]+$/, '') : abs;
}

function dirKey(dir: string, ctx: Ctx): string {
  return ctx.platform === 'win32' ? dir.toLowerCase() : dir;
}

async function realDirKey(dir: string, ctx: Ctx): Promise<string> {
  try {
    return dirKey(await fs.realpath(dir), ctx);
  } catch {
    return dirKey(dir, ctx);
  }
}

// ---------------------------------------------------------------------------
// PATH lookup

function pathDirs(ctx: Ctx): string[] {
  const raw = envGet(ctx.env as NodeJS.ProcessEnv, 'PATH', ctx.platform) ?? '';
  const delim = ctx.platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of raw.split(delim)) {
    const dir = d.trim().replace(/^"|"$/g, '');
    if (!dir) continue;
    const key = dirKey(dir, ctx);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(dir);
  }
  return out;
}

function pathExts(ctx: Ctx): string[] {
  const raw = envGet(ctx.env as NodeJS.ProcessEnv, 'PATHEXT', ctx.platform) ?? '.COM;.EXE;.BAT;.CMD';
  const exts = raw
    .split(';')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!exts.includes('.ps1')) exts.push('.ps1');
  return exts;
}

async function isRunnable(p: string, ctx: Ctx): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return false;
    return ctx.platform === 'win32' ? true : (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** `which`/`where`-like resolution honouring PATHEXT on Windows. */
async function whichTool(name: string, ctx: Ctx, dirs: string[]): Promise<string | undefined> {
  const exts = ctx.platform === 'win32' ? pathExts(ctx) : [];
  for (const dir of dirs) {
    const candidates = ctx.platform === 'win32' ? [...exts.map((e) => path.join(dir, name + e)), path.join(dir, name)] : [path.join(dir, name)];
    for (const c of candidates) if (await isRunnable(c, ctx)) return c;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// building profiles

interface Draft {
  profile: Profile;
  priority: number;
}

function configEnvFor(tool: ToolKind, env: Record<string, string>, ctx: Ctx, globalEnv: Record<string, string>): { configDir?: string; envKey?: string } {
  const key = CONFIG_ENV[tool];
  if (key) {
    const inline = env[key] ?? Object.entries(env).find(([k]) => k.toLowerCase() === key.toLowerCase() && ctx.platform === 'win32')?.[1];
    if (inline) return { configDir: normDir(inline, ctx), envKey: key };
    const g = globalEnv[key];
    if (g) {
      const dir = normDir(g, ctx);
      if (dir) return { configDir: dir, envKey: key };
    }
  }
  if (tool === 'gemini') {
    const g = env['GEMINI_CLI_HOME'] ?? globalEnv['GEMINI_CLI_HOME'];
    const base = g ? normDir(g, ctx) : undefined;
    if (base) return { configDir: path.join(base, '.gemini') };
  }
  const def = DEFAULT_DIR_NAME[tool];
  return def ? { configDir: path.join(ctx.home, def) } : {};
}

function profileFromInvocation(
  inv: Invocation,
  aliasName: string | undefined,
  source: ProfileSource,
  ctx: Ctx,
  globalEnv: Record<string, string>,
  resolvedCommand: string | undefined,
): Profile {
  const env: Record<string, string> = { ...inv.env };
  const { configDir, envKey } = configEnvFor(inv.tool, env, ctx, globalEnv);
  // file-level `export CLAUDE_CONFIG_DIR=...` applies to every launch of the tool: make it explicit
  if (envKey && env[envKey] === undefined && globalEnv[envKey] && configDir) env[envKey] = configDir;
  if (envKey && env[envKey] !== undefined && configDir) env[envKey] = configDir;
  const hasPath = /[\\/]/.test(inv.command);
  const command = hasPath ? inv.command : (resolvedCommand ?? inv.command);
  const id = slugify(aliasName ?? inv.tool);
  const p: Profile = {
    id,
    name: '',
    tool: inv.tool,
    command,
    args: inv.args,
    env,
    color: colorFor(id),
    source,
  };
  if (configDir) p.configDir = configDir;
  if (aliasName) p.aliasName = aliasName;
  return p;
}

function nameFor(p: Profile): string {
  const display = TOOL_DISPLAY[p.tool] ?? titleize(p.tool);
  const alias = p.aliasName;
  if (!alias) {
    if (p.configDir) {
      const base = path.basename(p.configDir).replace(/^\./, '');
      if (base.toLowerCase().startsWith(p.tool)) return titleize(base) || display;
    }
    return display;
  }
  if (alias.toLowerCase().includes(p.tool.replace('-', ''))) return titleize(alias);
  if (p.configDir) {
    const base = path.basename(p.configDir).replace(/^\./, '');
    if (base.toLowerCase().startsWith(p.tool) && base.length > p.tool.length) return titleize(base);
  }
  return `${display} (${alias})`;
}

// ---------------------------------------------------------------------------
// rc files

function rcFiles(home: string, platform: NodeJS.Platform): string[] {
  const j = (...p: string[]) => path.join(home, ...p);
  const files = [
    j('.zshrc'),
    j('.bashrc'),
    j('.bash_aliases'),
    j('.zshenv'),
    j('.zprofile'),
    j('.profile'),
    j('.bash_profile'),
    j('.bash_login'),
    j('.config', 'fish', 'config.fish'),
    // PowerShell $PROFILE variants
    j('Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    j('Documents', 'PowerShell', 'profile.ps1'),
    j('Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    j('Documents', 'WindowsPowerShell', 'profile.ps1'),
    j('OneDrive', 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
    j('OneDrive', 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'),
    j('.config', 'powershell', 'Microsoft.PowerShell_profile.ps1'),
    j('.config', 'powershell', 'profile.ps1'),
  ];
  void platform;
  return files;
}

async function dirFiles(dir: string, ext: RegExp): Promise<string[]> {
  try {
    const names = (await fs.readdir(dir)).filter((n) => ext.test(n)).sort();
    return names.map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

async function expandIncludePaths(raw: string, ctx: Ctx, locals: Record<string, string>): Promise<string[]> {
  const expanded = expandVars(raw, ctx, locals);
  let p = expanded;
  if (ctx.platform !== 'win32' && !/^[A-Za-z]:[\\/]/.test(p) && p.includes('\\') && shellKindForFile(p) === 'powershell') p = p.replace(/\\/g, '/');
  else if (path.sep === '/' && /\.ps1$/i.test(p)) p = p.replace(/\\/g, '/');
  if (/[$%`]/.test(p)) return [];
  if (!path.isAbsolute(p)) p = path.join(ctx.home, p);
  const base = path.basename(p);
  if (base.includes('*')) {
    const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return dirFiles(path.dirname(p), re);
  }
  return [p];
}

interface ScanState {
  defs: Array<{ def: ShellDef; file: string }>;
  exports: Record<string, string>;
  processed: Set<string>;
}

async function processRcFile(file: string, ctx: Ctx, st: ScanState, follow: boolean, queue: string[]): Promise<void> {
  const key = dirKey(path.resolve(file), ctx);
  if (st.processed.has(key)) return;
  const content = await readTextIfExists(file);
  if (content === undefined) return;
  st.processed.add(key);
  const shell = shellKindForFile(file);
  const parsed = parseShellFile(content, shell, ctx);
  for (const def of parsed.defs) st.defs.push({ def, file });
  for (const [k, v] of Object.entries(parsed.exports)) st.exports[k] = v;
  if (follow) {
    for (const raw of parsed.sources) {
      for (const inc of await expandIncludePaths(raw, ctx, {})) queue.push(inc);
    }
  }
}

async function scanShellFiles(ctx: Ctx): Promise<ScanState> {
  const st: ScanState = { defs: [], exports: {}, processed: new Set() };
  const top = [...rcFiles(ctx.home, ctx.platform)];
  top.push(...(await dirFiles(path.join(ctx.home, '.config', 'fish', 'conf.d'), /\.fish$/)));
  top.push(...(await dirFiles(path.join(ctx.home, '.config', 'fish', 'functions'), /\.fish$/)));
  top.push(...(await dirFiles(path.join(ctx.home, '.oh-my-zsh', 'custom'), /\.zsh$/)));
  const queue: string[] = [];
  for (const f of top) await processRcFile(f, ctx, st, true, queue);
  for (const f of queue) await processRcFile(f, ctx, st, false, []);
  return st;
}

// ---------------------------------------------------------------------------
// wrapper scripts on PATH

const TOOL_WORD = /\b(claude|codex|gemini|aider|opencode|cursor-agent)\b/;

async function scanWrapperScripts(ctx: Ctx, dirs: string[], globalEnv: Record<string, string>, resolve: (tool: ToolKind) => string | undefined): Promise<Profile[]> {
  const out: Profile[] = [];
  let budget = 6000;
  for (const dir of dirs) {
    if (ctx.platform !== 'win32' && SYSTEM_BIN_DIRS.has(dir)) continue;
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      continue;
    }
    names.sort();
    for (const name of names) {
      if (--budget < 0) return out;
      const file = path.join(dir, name);
      const ext = path.extname(name).toLowerCase();
      if (ctx.platform === 'win32' ? !['', '.cmd', '.bat', '.ps1', '.sh'].includes(ext) : ['.so', '.dylib', '.json', '.md', '.txt', '.js', '.mjs', '.py'].includes(ext)) continue;
      let st;
      try {
        st = await fs.stat(file);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0 || st.size > 4096) continue;
      if (ctx.platform !== 'win32' && (st.mode & 0o111) === 0) continue;
      let text: string;
      try {
        const buf = await fs.readFile(file);
        if (buf.includes(0)) continue;
        text = buf.toString('utf8');
      } catch {
        continue;
      }
      if (!TOOL_WORD.test(text)) continue;
      let shell: ShellKind = shellKindForFile(file);
      const shebang = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
      if (shebang) {
        const interp = `${shebang[1]} ${shebang[2] ?? ''}`;
        if (/fish/.test(interp)) shell = 'fish';
        else if (/pwsh|powershell/.test(interp)) shell = 'powershell';
        else if (!/(^|[\s/])(ba|z|da|k|a)?sh(\s|$)/.test(interp)) continue; // node/python/etc: not parseable
      } else if (shell === 'posix' && ctx.platform === 'win32' && ext === '') continue;
      const inv = analyzeBody(text, shell, ctx);
      if (!inv) continue;
      const aliasName = name.replace(/\.(cmd|bat|ps1|sh)$/i, '');
      const plain = aliasName === inv.tool && !Object.keys(inv.env).length && !inv.args.length;
      if (plain) continue;
      out.push(profileFromInvocation({ ...inv, command: file }, aliasName, 'script', ctx, globalEnv, resolve(inv.tool)));
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// config dirs

async function looksReal(dir: string, tool: ToolKind): Promise<boolean> {
  for (const m of REAL_MARKERS[tool] ?? []) if (await pathExists(path.join(dir, m))) return true;
  return false;
}

async function scanConfigDirs(ctx: Ctx): Promise<Array<{ tool: ToolKind; dir: string; base: string }>> {
  const found: Array<{ tool: ToolKind; dir: string; base: string }> = [];
  const consider = async (parent: string, re: RegExp, dotted: boolean) => {
    let entries: string[];
    try {
      entries = await fs.readdir(parent);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const m = re.exec(name);
      if (!m) continue;
      const tool = m[1] as ToolKind;
      const dir = path.join(parent, name);
      if (!(await isDirectory(dir))) continue;
      if (tool === 'gemini' && dotted && name !== '.gemini') continue; // no known env var to relocate extra gemini dirs
      if (!(await looksReal(dir, tool))) continue;
      found.push({ tool, dir, base: name });
    }
  };
  await consider(ctx.home, /^\.(claude|codex|gemini)(?:[-_.].+)?$/, true);
  await consider(path.join(ctx.home, '.config'), /^(claude|codex|gemini)(?:[-_.].+)?$/, false);
  return found;
}

// ---------------------------------------------------------------------------
// main

export async function discoverProfiles(opts: DiscoverOptions = {}): Promise<Profile[]> {
  const home = path.resolve(opts.home ?? os.homedir());
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const ctx: Ctx = { home, env: env as Record<string, string | undefined>, platform };
  const dirs = pathDirs(ctx);

  // resolve tools on PATH
  const onPath = new Map<ToolKind, string>();
  for (const tool of KNOWN_TOOLS) {
    const found = await whichTool(tool, ctx, dirs);
    if (found) onPath.set(tool, found);
  }
  const resolve = (tool: ToolKind) => onPath.get(tool);

  // shell rc files (aliases/functions/includes)
  const scan = await scanShellFiles(ctx);
  const globalEnv: Record<string, string> = {};
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'GEMINI_CLI_HOME']) {
    const real = envGet(env, key, platform);
    if (real) globalEnv[key] = real;
    if (scan.exports[key]) globalEnv[key] = scan.exports[key]!;
  }

  const drafts: Draft[] = [];

  // 2) aliases + functions (rc file order; later definitions of the same name override earlier ones in a shell, but we keep the first
  //    parse we saw per alias name which matches the usual single definition)
  for (const { def } of scan.defs) {
    const inv = analyzeBody(def.body, def.shell, ctx, def.locals, def.kind === 'alias' ? false : false);
    if (!inv) continue;
    const source: ProfileSource = def.kind === 'alias' ? 'alias' : 'function';
    drafts.push({ profile: profileFromInvocation(inv, def.name, source, ctx, globalEnv, resolve(inv.tool)), priority: 0 });
  }

  // 3) wrapper scripts
  for (const p of await scanWrapperScripts(ctx, dirs, globalEnv, resolve)) drafts.push({ profile: p, priority: 1 });

  // 1) plain tools on PATH
  for (const tool of KNOWN_TOOLS) {
    const cmd = onPath.get(tool);
    if (!cmd) continue;
    const inv: Invocation = { tool, command: cmd, args: [], env: {} };
    const p = profileFromInvocation(inv, tool, 'path', ctx, globalEnv, cmd);
    p.source = 'path';
    drafts.push({ profile: p, priority: 2 });
  }

  // dedupe: same alias name -> first wins; same (tool, configDir, args, alias) -> first wins
  const result: Profile[] = [];
  const byAlias = new Set<string>();
  const byKey = new Set<string>();
  const dirKeys = new Map<string, Set<string>>(); // tool -> configDirs covered
  const keyOf = (p: Profile, k: string) => `${p.tool}|${k}|${p.args.join('\u0001')}|${p.aliasName ?? ''}`;
  for (const { profile: p } of drafts) {
    const dk = p.configDir ? await realDirKey(p.configDir, ctx) : '';
    if (p.aliasName) {
      const an = `${platform === 'win32' ? p.aliasName.toLowerCase() : p.aliasName}`;
      if (byAlias.has(an)) continue;
      byAlias.add(an);
    }
    const key = keyOf(p, dk);
    if (byKey.has(key)) continue;
    byKey.add(key);
    if (!dirKeys.has(p.tool)) dirKeys.set(p.tool, new Set());
    if (dk) dirKeys.get(p.tool)!.add(dk);
    result.push(p);
  }

  // 4) bare config dirs not covered by anything above
  for (const { tool, dir, base } of await scanConfigDirs(ctx)) {
    const dk = await realDirKey(dir, ctx);
    if (dirKeys.get(tool)?.has(dk)) continue;
    const isDefault = base === DEFAULT_DIR_NAME[tool];
    const envKey = CONFIG_ENV[tool];
    const env: Record<string, string> = {};
    if (!isDefault && envKey) env[envKey] = dir;
    const id = slugify(path.basename(dir) === 'claude' || path.basename(dir) === 'codex' || path.basename(dir) === 'gemini' ? `${tool}-config` : base);
    const p: Profile = {
      id,
      name: '',
      tool,
      command: onPath.get(tool) ?? tool,
      args: [],
      env,
      configDir: dir,
      color: colorFor(id),
      source: 'config-dir',
    };
    if (!dirKeys.has(tool)) dirKeys.set(tool, new Set());
    dirKeys.get(tool)!.add(dk);
    result.push(p);
  }

  // unique ids and names
  const ids = new Set<string>();
  for (const p of result) {
    let id = p.id;
    for (let n = 2; ids.has(id); n++) id = `${p.id}-${n}`;
    ids.add(id);
    if (id !== p.id) {
      p.id = id;
      p.color = colorFor(id);
    }
    p.name = nameFor(p);
  }
  // distinct colours: on a hash collision take the next free palette entry (while any is left)
  const taken = new Set<string>();
  for (const p of [...result].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (taken.has(p.color) && taken.size < PALETTE.length) {
      const start = PALETTE.indexOf(p.color);
      for (let k = 1; k <= PALETTE.length; k++) {
        const cand = PALETTE[(start + k) % PALETTE.length]!;
        if (!taken.has(cand)) {
          p.color = cand;
          break;
        }
      }
    }
    taken.add(p.color);
  }
  const names = new Map<string, number>();
  for (const p of result) {
    const n = (names.get(p.name) ?? 0) + 1;
    names.set(p.name, n);
    if (n > 1) p.name = `${p.name} (${p.aliasName ?? p.id})`;
  }
  return result;
}

/** Saved (user edits / manual profiles) win over discovered ones; hidden flags are kept. */
export function mergeProfiles(discovered: Profile[], saved: Profile[]): Profile[] {
  const savedById = new Map(saved.map((p) => [p.id, p]));
  const out: Profile[] = [];
  const used = new Set<string>();
  for (const d of discovered) {
    const s = savedById.get(d.id);
    if (s) {
      used.add(d.id);
      out.push({ ...d, ...s, env: { ...(s.env ?? d.env) }, args: [...(s.args ?? d.args)] });
    } else out.push(d);
  }
  for (const s of saved) if (!used.has(s.id)) out.push(s);
  return out;
}
