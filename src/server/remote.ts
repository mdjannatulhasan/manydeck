import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './store.js';
import { randomToken } from './util.js';

/**
 * Remote access over Tailscale. `tailscale serve` forwards https://<this machine's Tailscale name> to the dashboard,
 * reachable only from devices signed into the same Tailscale account (never `funnel`, which would be public). The
 * dashboard then keeps one port and one token across restarts so a link saved on the phone keeps working.
 */
export interface RemoteConfig {
  /** https://<machine>.<tailnet>.ts.net */
  origin: string;
  port: number;
  token: string;
}

export const DEFAULT_REMOTE_PORT = 4780;
const remotePath = (mdHome: string): string => join(mdHome, 'remote.json');

export function readRemote(mdHome: string): RemoteConfig | undefined {
  const r = readJson<RemoteConfig>(remotePath(mdHome));
  return r && typeof r.origin === 'string' && Number.isInteger(r.port) && typeof r.token === 'string' ? r : undefined;
}

/** The tailscale command: on PATH, or inside the Mac app (which does not always install one). */
export function tailscaleBin(): string {
  const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
  try {
    execFileSync('tailscale', ['version'], { stdio: 'ignore' });
    return 'tailscale';
  } catch {
    if (existsSync(app)) return app;
    throw new Error('Tailscale is not installed (brew install --cask tailscale-app, then sign in)');
  }
}

/** This machine's Tailscale name, e.g. mac.tail1234.ts.net. */
export function tailscaleName(bin = tailscaleBin()): string {
  const st = JSON.parse(execFileSync(bin, ['status', '--json'], { encoding: 'utf8' })) as { BackendState?: string; Self?: { DNSName?: string } };
  const name = st.Self?.DNSName?.replace(/\.$/, '');
  if (st.BackendState !== 'Running' || !name) throw new Error('Tailscale is not connected: open the Tailscale app and sign in');
  return name;
}

/** Saves the remote setting (the token is kept if one exists) and starts `tailscale serve` in the background. */
export function enableRemote(mdHome: string, port = readRemote(mdHome)?.port ?? DEFAULT_REMOTE_PORT): RemoteConfig {
  const bin = tailscaleBin();
  const cfg: RemoteConfig = { origin: `https://${tailscaleName(bin)}`, port, token: readRemote(mdHome)?.token ?? randomToken(24) };
  // output shown: the first time, Tailscale prints a link to enable Serve for the account and waits until it is
  execFileSync(bin, ['serve', '--bg', '--https=443', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'inherit', 'inherit'] });
  writeJsonAtomic(remotePath(mdHome), cfg, 0o600);
  return cfg;
}

/** Stops `tailscale serve` on 443 and forgets the setting (the next start picks a new port and token again). */
export function disableRemote(mdHome: string): void {
  try {
    execFileSync(tailscaleBin(), ['serve', '--https=443', 'off'], { stdio: ['ignore', 'ignore', 'inherit'] });
  } finally {
    rmSync(remotePath(mdHome), { force: true });
  }
}
