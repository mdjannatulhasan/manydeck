import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Profile, Session, Settings, Template } from '../shared/types.js';

/**
 * What config.json keeps for a profile. Manual profiles are stored whole; for discovered profiles only the user's
 * overrides are stored (never the discovered env, which may hold API keys copied from an alias): `envSet` / `envUnset`
 * are the user's env diff relative to what discovery finds.
 */
export type StoredProfile = Partial<Profile> & { id: string; envSet?: Record<string, string>; envUnset?: string[] };

export interface Config {
  profiles: StoredProfile[]; // user edits + manual profiles
  templates: Template[];
  settings: Settings;
  recents: string[];
}

export const DEFAULT_SETTINGS: Settings = {
  sound: true,
  desktopNotifications: true,
  shellWrapInstalled: false,
  autoInstallHooks: true,
  autoInstallShellWrap: true,
};

export function defaultConfig(): Config {
  return { profiles: [], templates: [], settings: { ...DEFAULT_SETTINGS }, recents: [] };
}

export function writeJsonAtomic(file: string, data: unknown, mode?: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), mode !== undefined ? { mode } : undefined);
  renameSync(tmp, file);
  if (mode !== undefined) {
    try {
      chmodSync(file, mode);
    } catch {
      /* best effort (Windows) */
    }
  }
}

export function readJson<T>(file: string): T | undefined {
  try {
    if (!existsSync(file)) return undefined;
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export class ConfigStore {
  private cfg: Config;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly file: string) {
    const raw = readJson<Partial<Config>>(file);
    const d = defaultConfig();
    this.cfg = {
      profiles: Array.isArray(raw?.profiles) ? raw!.profiles : d.profiles,
      templates: Array.isArray(raw?.templates) ? raw!.templates : d.templates,
      settings: { ...d.settings, ...(raw?.settings ?? {}) },
      recents: Array.isArray(raw?.recents) ? raw!.recents.filter((x) => typeof x === 'string') : d.recents,
    };
  }

  get data(): Config {
    return this.cfg;
  }

  save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 200);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      writeJsonAtomic(this.file, this.cfg, 0o600);
    } catch (e) {
      console.error('[manydeck] cannot write config.json:', e instanceof Error ? e.message : e);
    }
  }

  addRecent(cwd: string): void {
    this.cfg.recents = [cwd, ...this.cfg.recents.filter((r) => r !== cwd)].slice(0, 15);
    this.save();
  }
}

export interface StateFile {
  sessions: Session[];
  rawOffsets?: Record<string, number>;
  /** watch-only sessions the user dismissed, by ExternalInfo key; `listed`: seen running since */
  dismissed?: Record<string, { listed: boolean }>;
}

export class StateStore {
  private timer: NodeJS.Timeout | undefined;
  constructor(private readonly file: string) {}

  load(): Required<StateFile> {
    const raw = readJson<StateFile>(this.file);
    return {
      sessions: Array.isArray(raw?.sessions) ? raw!.sessions : [],
      rawOffsets: raw?.rawOffsets && typeof raw.rawOffsets === 'object' ? raw.rawOffsets : {},
      dismissed: raw?.dismissed && typeof raw.dismissed === 'object' ? raw.dismissed : {},
    };
  }

  schedule(get: () => StateFile): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.write(get());
    }, 300);
    this.timer.unref?.();
  }

  write(file: StateFile): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    try {
      writeJsonAtomic(this.file, file, 0o600);
    } catch (e) {
      console.error('[manydeck] cannot write state.json:', e instanceof Error ? e.message : e);
    }
  }
}
