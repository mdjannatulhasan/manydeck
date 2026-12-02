import { join } from 'node:path';
import {
  claudeHooksInstalled,
  discoverProfiles,
  ensureHookScript,
  installClaudeHooks,
  uninstallClaudeHooks,
} from '../core/index.js';
import type { Profile, ToolKind } from '../shared/types.js';
import type { ConfigStore, StoredProfile } from './store.js';
import { ApiError, colorFor, errMsg, slugify } from './util.js';

export interface ProfileServiceOptions {
  mdHome: string;
  home: string;
  discoveryEnv?: NodeJS.ProcessEnv;
}

/** Env values of keys matching this are never sent to the browser unmasked. */
export const SECRET_KEY = /(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i;
export const MASK = '••••';

export function maskEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).map(([k, v]) => [k, SECRET_KEY.test(k) && v !== '' ? MASK : v]));
}

export function maskProfile(p: Profile): Profile {
  return { ...p, env: maskEnv(p.env) };
}

function sameEnv(a: string | undefined, b: string | undefined): boolean {
  return a === b;
}

const TOOLS: ToolKind[] = ['claude', 'codex', 'gemini', 'aider', 'opencode', 'cursor-agent', 'custom'];

export class ProfileService {
  private discovered: Profile[] = [];
  private hooks = new Map<string, boolean>();

  constructor(
    private readonly cfg: ConfigStore,
    private readonly opts: ProfileServiceOptions,
  ) {}

  /** Directory whose settings.json carries the Claude hooks for this profile. */
  claudeDir(p: Profile): string {
    return p.configDir ?? p.env.CLAUDE_CONFIG_DIR ?? join(this.opts.home, '.claude');
  }

  async rescan(): Promise<Profile[]> {
    try {
      this.discovered = await discoverProfiles({ home: this.opts.home, ...(this.opts.discoveryEnv ? { env: this.opts.discoveryEnv } : {}) });
    } catch (e) {
      console.error('[manydeck] profile discovery failed:', errMsg(e));
      this.discovered = [];
    }
    this.migrateStored();
    await this.refreshHooks();
    return this.listPublic();
  }

  async refreshHooks(): Promise<void> {
    for (const p of this.mergedRaw()) {
      if (p.tool !== 'claude') continue;
      try {
        this.hooks.set(p.id, await claudeHooksInstalled(this.claudeDir(p)));
      } catch {
        this.hooks.set(p.id, false);
      }
    }
  }

  /** Discovered values (recomputed on every start/rescan) with the stored user overrides applied; manual profiles appended. */
  private mergedRaw(): Profile[] {
    const stored = new Map(this.cfg.data.profiles.map((s) => [s.id, s]));
    const out: Profile[] = [];
    const used = new Set<string>();
    for (const d of this.discovered) {
      const o = stored.get(d.id);
      if (!o || o.source === 'manual') {
        out.push({ ...d, env: { ...d.env }, args: [...d.args] });
        continue;
      }
      used.add(d.id);
      const env: Record<string, string> = { ...d.env, ...(o.envSet ?? {}) };
      for (const k of o.envUnset ?? []) delete env[k];
      out.push({
        ...d,
        ...(o.name ? { name: o.name } : {}),
        ...(o.color ? { color: o.color } : {}),
        ...(o.hidden !== undefined ? { hidden: o.hidden } : {}),
        ...(o.command ? { command: o.command } : {}),
        ...(o.configDir ? { configDir: o.configDir } : {}),
        args: o.args ? [...o.args] : [...d.args],
        env,
      });
    }
    for (const s of this.cfg.data.profiles) {
      if (used.has(s.id) || s.source !== 'manual') continue;
      out.push({ ...(s as Profile), env: { ...(s.env ?? {}) }, args: [...(s.args ?? [])] });
    }
    return out;
  }

  /** Full profiles including real env values: server-internal use only. */
  list(): Profile[] {
    return this.mergedRaw().map((p) => {
      const out: Profile = { ...p };
      if (p.tool === 'claude') out.hooksInstalled = this.hooks.get(p.id) ?? false;
      else delete out.hooksInstalled;
      return out;
    });
  }

  /** What may leave the process (REST, WS, AppState): secret-looking env values are masked. */
  listPublic(): Profile[] {
    return this.list().map(maskProfile);
  }

  get(id: string): Profile | undefined {
    return this.list().find((p) => p.id === id);
  }

  getPublic(id: string): Profile {
    return maskProfile(this.get(id)!);
  }

  /** Drop discovered env that older versions wrote to config.json (it may contain API keys) and convert to a diff. */
  private migrateStored(): void {
    let changed = false;
    this.cfg.data.profiles = this.cfg.data.profiles.map((s) => {
      if (s.source === 'manual' || !s.env) return s;
      const d = this.discovered.find((x) => x.id === s.id);
      const { env, ...rest } = s;
      const next: StoredProfile = { ...rest };
      if (d) Object.assign(next, this.envDiff(d.env, env));
      changed = true;
      return next;
    });
    // pin each discovered profile's colour the first time we see it, so it cannot shift when other profiles appear
    for (const d of this.discovered) {
      const o = this.cfg.data.profiles.find((x) => x.id === d.id);
      if (!o) {
        this.cfg.data.profiles.push({ id: d.id, source: d.source, color: d.color });
        changed = true;
      } else if (o.source !== 'manual' && !o.color) {
        o.color = d.color;
        changed = true;
      }
    }
    if (changed) this.cfg.save();
  }

  private envDiff(base: Record<string, string>, env: Record<string, string>): { envSet?: Record<string, string>; envUnset?: string[] } {
    const set: Record<string, string> = {};
    const unset: string[] = [];
    for (const [k, v] of Object.entries(env)) if (!sameEnv(base[k], v)) set[k] = v;
    for (const k of Object.keys(base)) if (!(k in env)) unset.push(k);
    return { ...(Object.keys(set).length ? { envSet: set } : {}), ...(unset.length ? { envUnset: unset } : {}) };
  }

  /** Persist a profile: manual ones whole, discovered ones as overrides only (never the discovered env). */
  private saveProfile(p: Profile): void {
    const arr = this.cfg.data.profiles;
    let stored: StoredProfile;
    const d = p.source === 'manual' ? undefined : this.discovered.find((x) => x.id === p.id);
    if (!d) {
      const clean: Profile = { ...p };
      delete clean.hooksInstalled;
      stored = clean;
    } else {
      stored = { id: p.id, source: d.source };
      if (p.name !== d.name) stored.name = p.name;
      if (p.color !== d.color) stored.color = p.color;
      if (p.hidden !== d.hidden && p.hidden !== undefined) stored.hidden = p.hidden;
      if (p.command !== d.command) stored.command = p.command;
      if (p.configDir !== d.configDir && p.configDir) stored.configDir = p.configDir;
      if (JSON.stringify(p.args) !== JSON.stringify(d.args)) stored.args = p.args;
      Object.assign(stored, this.envDiff(d.env, p.env));
    }
    const i = arr.findIndex((x) => x.id === p.id);
    if (i >= 0) arr[i] = stored;
    else arr.push(stored);
    this.cfg.save();
  }

  add(body: Partial<Profile>): Profile {
    if (!body.command || typeof body.command !== 'string') throw new ApiError(400, 'command is required');
    const name = (body.name ?? body.command).toString();
    const tool: ToolKind = body.tool && TOOLS.includes(body.tool) ? body.tool : 'custom';
    let id = slugify(body.id ?? name);
    const taken = new Set(this.list().map((p) => p.id));
    if (taken.has(id)) {
      let n = 2;
      while (taken.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    const p: Profile = {
      id,
      name,
      tool,
      command: body.command,
      args: Array.isArray(body.args) ? body.args.map(String) : [],
      env: body.env && typeof body.env === 'object' ? Object.fromEntries(Object.entries(body.env).map(([k, v]) => [k, String(v)])) : {},
      color: body.color || colorFor(id),
      source: 'manual',
      ...(body.configDir ? { configDir: body.configDir } : {}),
      ...(body.aliasName ? { aliasName: body.aliasName } : {}),
      ...(body.hidden ? { hidden: true } : {}),
    };
    this.saveProfile(p);
    return this.getPublic(id);
  }

  patch(id: string, body: Partial<Profile>): Profile {
    const cur = this.get(id);
    if (!cur) throw new ApiError(404, `unknown profile ${id}`);
    const next: Profile = { ...cur };
    if (typeof body.name === 'string' && body.name.trim()) next.name = body.name.trim();
    if (typeof body.color === 'string' && body.color) next.color = body.color;
    if (typeof body.hidden === 'boolean') next.hidden = body.hidden;
    if (body.env && typeof body.env === 'object') {
      // a value left at the mask means "unchanged": keep the real one
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.env)) {
        if (String(v) === MASK) {
          if (cur.env[k] !== undefined) env[k] = cur.env[k]!;
        } else env[k] = String(v);
      }
      next.env = env;
    }
    if (Array.isArray(body.args)) next.args = body.args.map(String);
    if (typeof body.command === 'string' && body.command) next.command = body.command;
    if (typeof body.configDir === 'string') next.configDir = body.configDir;
    this.saveProfile(next);
    return this.getPublic(id);
  }

  remove(id: string): void {
    const cur = this.get(id);
    if (!cur) throw new ApiError(404, `unknown profile ${id}`);
    if (cur.source === 'manual') {
      this.cfg.data.profiles = this.cfg.data.profiles.filter((p) => p.id !== id);
      this.cfg.save();
    } else {
      this.saveProfile({ ...cur, hidden: true });
    }
  }

  private claudeProfile(id: string): Profile {
    const p = this.get(id);
    if (!p) throw new ApiError(404, `unknown profile ${id}`);
    if (p.tool !== 'claude') throw new ApiError(400, 'hooks are only supported for Claude profiles');
    return p;
  }

  async installHooks(id: string): Promise<Profile> {
    const p = this.claudeProfile(id);
    try {
      const hook = await ensureHookScript(this.opts.mdHome);
      await installClaudeHooks(this.claudeDir(p), hook);
    } catch (e) {
      throw new ApiError(500, errMsg(e));
    }
    this.hooks.set(id, true);
    return this.getPublic(id);
  }

  async uninstallHooks(id: string): Promise<Profile> {
    const p = this.claudeProfile(id);
    try {
      await uninstallClaudeHooks(this.claudeDir(p));
    } catch (e) {
      throw new ApiError(500, errMsg(e));
    }
    this.hooks.set(id, false);
    return this.getPublic(id);
  }

  /** Install hooks on every visible Claude profile (used at start when settings.autoInstallHooks). */
  async autoInstall(): Promise<void> {
    const hook = await ensureHookScript(this.opts.mdHome);
    for (const p of this.list()) {
      if (p.tool !== 'claude' || p.hidden) continue;
      try {
        await installClaudeHooks(this.claudeDir(p), hook);
        this.hooks.set(p.id, true);
      } catch (e) {
        console.error(`[manydeck] could not install hooks for ${p.id}:`, errMsg(e));
      }
    }
  }
}
