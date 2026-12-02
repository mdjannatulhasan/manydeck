import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { HOOK_SCRIPT_CONTENT, HOOK_SCRIPT_MARKER } from './hookScript.js';
import { atomicWrite, backupFile, readTextIfExists } from './util.js';

/** Events whose presence defines "hooks installed". */
export const CORE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'] as const;
/** Additional events installed for faster attention detection (PermissionRequest fires when the prompt appears, Notification ~6s later). */
export const EXTRA_HOOK_EVENTS = ['PermissionRequest'] as const;
export const HOOK_EVENTS: readonly string[] = [...CORE_HOOK_EVENTS, ...EXTRA_HOOK_EVENTS];

export const BACKUP_LABEL = 'manydeck-backup';

export async function ensureHookScript(mdHome: string): Promise<string> {
  const file = path.join(mdHome, 'hook.cjs');
  const existing = await readTextIfExists(file);
  if (existing !== HOOK_SCRIPT_CONTENT) await atomicWrite(file, HOOK_SCRIPT_CONTENT, 0o755);
  else await fs.chmod(file, 0o755).catch(() => undefined);
  return file;
}

/** `node "<hook.cjs>" <Event>`; path quoted for spaces; backslashes become forward slashes so the same string works in bash, cmd and PowerShell. */
export function hookCommand(hookScriptPath: string, event: string): string {
  let p = hookScriptPath;
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) p = p.replace(/\\/g, '/');
  p = p.replace(/(["$`\\])/g, '\\$1');
  return `node "${p}" ${event}`;
}

const OUR_COMMAND = /^\s*node\s+"((?:[^"\\]|\\.)*)"\s+([A-Za-z]+)\s*$/;

interface Handler {
  type?: string;
  command?: string;
  [k: string]: unknown;
}
interface Group {
  matcher?: string;
  hooks?: Handler[];
  [k: string]: unknown;
}

/** Is this handler one of ours? Matches `node "<...>/hook.cjs" <Event>` where the script is manydeck's (marker in file, or 'manydeck' in path). */
async function isOurs(h: unknown, cache: Map<string, boolean>): Promise<boolean> {
  if (!h || typeof h !== 'object') return false;
  const cmd = (h as Handler).command;
  if (typeof cmd !== 'string') return false;
  const m = OUR_COMMAND.exec(cmd);
  if (!m) return false;
  const script = m[1]!.replace(/\\(.)/g, '$1');
  if (path.basename(script.replace(/\\/g, '/')) !== 'hook.cjs') return false;
  if (/manydeck/i.test(script)) return true;
  const cached = cache.get(script);
  if (cached !== undefined) return cached;
  const text = await readTextIfExists(script, 64 * 1024);
  const ok = !!text && text.includes(HOOK_SCRIPT_MARKER);
  cache.set(script, ok);
  return ok;
}

interface Loaded {
  file: string;
  exists: boolean;
  raw: string;
  settings: Record<string, unknown>;
  indent: string | number;
}

async function loadSettings(configDir: string): Promise<Loaded> {
  const file = path.join(configDir, 'settings.json');
  let raw: string | undefined;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${(e as Error).message}`);
  }
  if (raw === undefined || raw.trim() === '') {
    return { file, exists: raw !== undefined, raw: raw ?? '', settings: {}, indent: 2 };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch (e) {
    throw new Error(`${file} is not valid JSON (${(e as Error).message}); refusing to modify it. Fix or remove the file and retry.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON object; refusing to modify it.`);
  }
  const m = /^[ \t]+(?=")/m.exec(raw);
  const indent: string | number = m ? (m[0].includes('\t') ? '\t' : m[0].length) : 2;
  return { file, exists: true, raw, settings: parsed as Record<string, unknown>, indent };
}

function hooksObject(l: Loaded, create: boolean): Record<string, unknown> | undefined {
  const h = l.settings.hooks;
  if (h === undefined) {
    if (!create) return undefined;
    const o: Record<string, unknown> = {};
    l.settings.hooks = o;
    return o;
  }
  if (!h || typeof h !== 'object' || Array.isArray(h)) {
    throw new Error(`${l.file}: "hooks" must be an object; refusing to modify it.`);
  }
  return h as Record<string, unknown>;
}

function groupsFor(l: Loaded, hooks: Record<string, unknown>, event: string, create: boolean): Group[] | undefined {
  const g = hooks[event];
  if (g === undefined) {
    if (!create) return undefined;
    const arr: Group[] = [];
    hooks[event] = arr;
    return arr;
  }
  if (!Array.isArray(g)) throw new Error(`${l.file}: hooks.${event} must be an array; refusing to modify it.`);
  return g as Group[];
}

async function save(l: Loaded): Promise<string | undefined> {
  let backupPath: string | undefined;
  if (l.exists && l.raw.trim() !== '') backupPath = await backupFile(l.file, BACKUP_LABEL);
  await atomicWrite(l.file, JSON.stringify(l.settings, null, l.indent) + '\n');
  return backupPath;
}

export async function installClaudeHooks(configDir: string, hookScriptPath: string): Promise<{ changed: boolean; backupPath?: string }> {
  const l = await loadSettings(configDir);
  const cache = new Map<string, boolean>();
  const hooks = hooksObject(l, true)!;
  let changed = false;

  for (const event of HOOK_EVENTS) {
    const command = hookCommand(hookScriptPath, event);
    const groups = groupsFor(l, hooks, event, true)!;
    let found = false;
    for (const g of groups) {
      if (!g || !Array.isArray(g.hooks)) continue;
      for (const h of g.hooks) {
        if (await isOurs(h, cache)) {
          if (!found) {
            found = true;
            if (h.command !== command || h.type !== 'command') {
              h.command = command;
              h.type = 'command';
              changed = true;
            }
          }
        }
      }
    }
    if (!found) {
      groups.push({ hooks: [{ type: 'command', command }] });
      changed = true;
    }
  }
  if (!changed) return { changed: false };
  const backupPath = await save(l);
  return backupPath ? { changed: true, backupPath } : { changed: true };
}

export async function uninstallClaudeHooks(configDir: string): Promise<{ changed: boolean }> {
  const l = await loadSettings(configDir);
  if (!l.exists) return { changed: false };
  const hooks = hooksObject(l, false);
  if (!hooks) return { changed: false };
  const cache = new Map<string, boolean>();
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const kept: Group[] = [];
    let eventChanged = false;
    for (const g of groups as Group[]) {
      if (!g || !Array.isArray(g.hooks)) {
        kept.push(g);
        continue;
      }
      const remaining: Handler[] = [];
      for (const h of g.hooks) {
        if (await isOurs(h, cache)) {
          changed = true;
          eventChanged = true;
        } else remaining.push(h);
      }
      if (remaining.length !== g.hooks.length) {
        if (remaining.length) kept.push({ ...g, hooks: remaining });
      } else kept.push(g);
    }
    if (eventChanged) {
      if (kept.length) hooks[event] = kept;
      else delete hooks[event];
    }
  }
  if (!changed) return { changed: false };
  if (Object.keys(hooks).length === 0) delete l.settings.hooks;
  await save(l);
  return { changed: true };
}

export async function claudeHooksInstalled(configDir: string): Promise<boolean> {
  try {
    const l = await loadSettings(configDir);
    const hooks = hooksObject(l, false);
    if (!hooks) return false;
    const cache = new Map<string, boolean>();
    for (const event of CORE_HOOK_EVENTS) {
      const groups = hooks[event];
      if (!Array.isArray(groups)) return false;
      let ok = false;
      for (const g of groups as Group[]) {
        if (g && Array.isArray(g.hooks)) for (const h of g.hooks) if (await isOurs(h, cache)) ok = true;
      }
      if (!ok) return false;
    }
    return true;
  } catch {
    return false;
  }
}
