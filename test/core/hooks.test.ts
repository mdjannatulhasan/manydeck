import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claudeHooksInstalled,
  ensureHookScript,
  hookCommand,
  HOOK_EVENTS,
  installClaudeHooks,
  uninstallClaudeHooks,
} from '../../src/core/index.js';
import { rmrf, tmpDir, writeFile } from './helpers.js';

let root: string;
let cfg: string;
let mdHome: string;
beforeEach(async () => {
  root = await tmpDir();
  cfg = path.join(root, '.claude-test');
  mdHome = path.join(root, 'md home'); // space on purpose
});
afterEach(async () => {
  await rmrf(root);
});

const readSettings = async () => JSON.parse(await fs.readFile(path.join(cfg, 'settings.json'), 'utf8'));
const backups = async () => (await fs.readdir(cfg)).filter((n) => n.startsWith('settings.json.manydeck-backup-'));

describe('ensureHookScript', () => {
  it('writes an executable CommonJS script and is idempotent', async () => {
    const p = await ensureHookScript(mdHome);
    expect(p).toBe(path.join(mdHome, 'hook.cjs'));
    const a = await fs.readFile(p, 'utf8');
    expect(a).toContain('MANYDECK_HOOK_SCRIPT');
    expect(a).toContain('/api/hook');
    expect(a).toContain('x-manydeck-hook');
    expect(a).not.toMatch(/\bimport\s|\bexport\s/);
    if (process.platform !== 'win32') expect((await fs.stat(p)).mode & 0o111).not.toBe(0);
    const mtime = (await fs.stat(p)).mtimeMs;
    await ensureHookScript(mdHome);
    expect((await fs.stat(p)).mtimeMs).toBe(mtime);
  });
  it('repairs a modified script', async () => {
    const p = await ensureHookScript(mdHome);
    await fs.writeFile(p, 'tampered');
    await ensureHookScript(mdHome);
    expect(await fs.readFile(p, 'utf8')).toContain('MANYDECK_HOOK_SCRIPT');
  });
});

// paths are written with forward slashes on Windows so the command works in Git Bash, cmd and PowerShell
const fwd = (p: string): string => p.replace(/\\/g, '/');

describe('installClaudeHooks', () => {
  it('creates settings.json when missing (no backup), with the documented structure', async () => {
    const script = await ensureHookScript(mdHome);
    const r = await installClaudeHooks(cfg, script);
    expect(r).toEqual({ changed: true });
    const s = await readSettings();
    for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd']) {
      expect(s.hooks[ev]).toEqual([{ hooks: [{ type: 'command', command: `node "${fwd(script)}" ${ev}` }] }]);
    }
    expect(HOOK_EVENTS).toContain('PermissionRequest');
    expect(await claudeHooksInstalled(cfg)).toBe(true);
    expect(await backups()).toEqual([]);
  });

  it('is idempotent: second install changes nothing', async () => {
    const script = await ensureHookScript(mdHome);
    await installClaudeHooks(cfg, script);
    const before = await fs.readFile(path.join(cfg, 'settings.json'), 'utf8');
    const r = await installClaudeHooks(cfg, script);
    expect(r).toEqual({ changed: false });
    expect(await fs.readFile(path.join(cfg, 'settings.json'), 'utf8')).toBe(before);
    expect(await backups()).toEqual([]);
  });

  it('preserves other settings and existing hooks, creates a backup', async () => {
    const original = {
      model: 'opus',
      permissions: { allow: ['Bash(ls:*)'] },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
        Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/notify-me' }] }],
        UserHook: [{ hooks: [] }],
      },
    };
    await writeFile(path.join(cfg, 'settings.json'), JSON.stringify(original, null, 4));
    const script = await ensureHookScript(mdHome);
    const r = await installClaudeHooks(cfg, script);
    expect(r.changed).toBe(true);
    expect(r.backupPath).toMatch(/settings\.json\.manydeck-backup-\d+/);
    expect(JSON.parse(await fs.readFile(r.backupPath!, 'utf8'))).toEqual(original);
    const s = await readSettings();
    expect(s.model).toBe('opus');
    expect(s.permissions).toEqual(original.permissions);
    expect(s.hooks.UserHook).toEqual(original.hooks.UserHook);
    expect(s.hooks.PreToolUse[0]).toEqual(original.hooks.PreToolUse[0]);
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(s.hooks.Stop[0]).toEqual(original.hooks.Stop[0]);
    expect(s.hooks.Stop).toHaveLength(2);
    // indentation of the original (4 spaces) is kept
    expect(await fs.readFile(path.join(cfg, 'settings.json'), 'utf8')).toMatch(/\n {4}"model"/);
  });

  it('refuses invalid JSON without touching the file', async () => {
    const file = path.join(cfg, 'settings.json');
    await writeFile(file, '{ "hooks": { oops');
    await expect(installClaudeHooks(cfg, await ensureHookScript(mdHome))).rejects.toThrow(/not valid JSON/);
    expect(await fs.readFile(file, 'utf8')).toBe('{ "hooks": { oops');
    expect(await backups()).toEqual([]);
    expect(await claudeHooksInstalled(cfg)).toBe(false);
    await expect(uninstallClaudeHooks(cfg)).rejects.toThrow(/not valid JSON/);
  });

  it('refuses unexpected shapes', async () => {
    await writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ hooks: [] }));
    await expect(installClaudeHooks(cfg, await ensureHookScript(mdHome))).rejects.toThrow(/"hooks" must be an object/);
    await writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ hooks: { Stop: {} } }));
    await expect(installClaudeHooks(cfg, await ensureHookScript(mdHome))).rejects.toThrow(/hooks\.Stop must be an array/);
  });

  it('treats an empty file as {}', async () => {
    await writeFile(path.join(cfg, 'settings.json'), '');
    expect((await installClaudeHooks(cfg, await ensureHookScript(mdHome))).changed).toBe(true);
    expect(await claudeHooksInstalled(cfg)).toBe(true);
  });

  it('updates the command when the script path moves, without duplicating', async () => {
    const a = await ensureHookScript(mdHome);
    await installClaudeHooks(cfg, a);
    const other = await ensureHookScript(path.join(root, 'other-manydeck'));
    const r = await installClaudeHooks(cfg, other);
    expect(r.changed).toBe(true);
    const s = await readSettings();
    expect(s.hooks.Stop).toHaveLength(1);
    expect(s.hooks.Stop[0].hooks[0].command).toBe(`node "${fwd(other)}" Stop`);
  });

  it('quotes paths with spaces and normalises windows separators', () => {
    expect(hookCommand('/a b/c/hook.cjs', 'Stop')).toBe('node "/a b/c/hook.cjs" Stop');
    expect(hookCommand('C:\\Users\\me\\My Dir\\.manydeck\\hook.cjs', 'Stop')).toBe('node "C:/Users/me/My Dir/.manydeck/hook.cjs" Stop');
  });
});

describe('uninstallClaudeHooks', () => {
  it('removes only our hooks and leaves the rest byte-semantically equal', async () => {
    const original = {
      model: 'opus',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo user-hook' }] }],
        Stop: [{ hooks: [{ type: 'command', command: '/usr/local/bin/notify-me' }] }],
      },
    };
    await writeFile(path.join(cfg, 'settings.json'), JSON.stringify(original, null, 2) + '\n');
    const script = await ensureHookScript(mdHome);
    await installClaudeHooks(cfg, script);
    expect(await claudeHooksInstalled(cfg)).toBe(true);
    const r = await uninstallClaudeHooks(cfg);
    expect(r.changed).toBe(true);
    expect(await readSettings()).toEqual(original);
    expect(await claudeHooksInstalled(cfg)).toBe(false);
    expect(await uninstallClaudeHooks(cfg)).toEqual({ changed: false });
  });

  it('drops the hooks key entirely when nothing else is left', async () => {
    await writeFile(path.join(cfg, 'settings.json'), JSON.stringify({ model: 'x' }));
    await installClaudeHooks(cfg, await ensureHookScript(mdHome));
    await uninstallClaudeHooks(cfg);
    expect(await readSettings()).toEqual({ model: 'x' });
  });

  it('finds our hooks even when the home path does not contain "manydeck" (marker in script)', async () => {
    const script = await ensureHookScript(path.join(root, 'custom-home'));
    await installClaudeHooks(cfg, script);
    expect(await claudeHooksInstalled(cfg)).toBe(true);
    expect((await uninstallClaudeHooks(cfg)).changed).toBe(true);
  });

  it('does not remove an unrelated user hook that is also called hook.cjs', async () => {
    const mine = path.join(root, 'proj', 'hook.cjs');
    await writeFile(mine, 'console.log(1)');
    await writeFile(
      path.join(cfg, 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${mine}" Stop` }] }] } }),
    );
    expect(await uninstallClaudeHooks(cfg)).toEqual({ changed: false });
  });

  it('missing settings is a no-op', async () => {
    expect(await uninstallClaudeHooks(cfg)).toEqual({ changed: false });
    expect(await claudeHooksInstalled(cfg)).toBe(false);
  });
});

describe('hook.cjs runtime', () => {
  function run(script: string, args: string[], env: Record<string, string>, stdin?: string) {
    return new Promise<{ code: number | null; out: string; ms: number }>((resolve) => {
      const t0 = Date.now();
      const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => resolve({ code, out, ms: Date.now() - t0 }));
      if (stdin !== undefined) child.stdin.end(stdin);
      else child.stdin.end();
    });
  }

  it('posts event + payload with secret header and session id', async () => {
    const script = await ensureHookScript(mdHome);
    const seen: Array<{ headers: http.IncomingHttpHeaders; body: any; url?: string }> = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        seen.push({ headers: req.headers, body: JSON.parse(b), url: req.url });
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as any).port as number;
    await writeFile(path.join(mdHome, 'server.json'), JSON.stringify({ port, token: 't', hookSecret: 's3cret', pid: 1 }));
    const payload = { session_id: 'abc', transcript_path: '/x.jsonl', message: 'hi', notification_type: 'permission_prompt' };
    const r = await run(script, ['Notification'], { MANYDECK_HOME: mdHome, MANYDECK_SESSION_ID: 'sess1' }, JSON.stringify(payload));
    server.close();
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe('/api/hook');
    expect(seen[0]!.headers['x-manydeck-hook']).toBe('s3cret');
    expect(seen[0]!.body).toEqual({ sessionId: 'sess1', event: 'Notification', payload });
  });

  it('omits sessionId for untracked sessions and tolerates non-JSON stdin', async () => {
    const script = await ensureHookScript(mdHome);
    const seen: any[] = [];
    const server = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => {
        seen.push(JSON.parse(b));
        res.end('{}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    await writeFile(path.join(mdHome, 'server.json'), JSON.stringify({ port: (server.address() as any).port, hookSecret: 'x' }));
    const r = await run(script, ['Stop'], { MANYDECK_HOME: mdHome }, 'not json');
    server.close();
    expect(r.code).toBe(0);
    expect(seen[0].sessionId).toBeUndefined();
    expect(seen[0].event).toBe('Stop');
    expect(seen[0].payload).toEqual({ raw: 'not json' });
  });

  it('exits 0 silently when server.json is missing, server is down, or server hangs', async () => {
    const script = await ensureHookScript(mdHome);
    let r = await run(script, ['Stop'], { MANYDECK_HOME: path.join(root, 'nope') }, '{}');
    expect(r).toMatchObject({ code: 0, out: '' });
    // dead port
    await writeFile(path.join(mdHome, 'server.json'), JSON.stringify({ port: 1, hookSecret: 'x' }));
    r = await run(script, ['Stop'], { MANYDECK_HOME: mdHome }, '{}');
    expect(r).toMatchObject({ code: 0, out: '' });
    // hanging server
    const server = http.createServer(() => {
      /* never respond */
    });
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    await writeFile(path.join(mdHome, 'server.json'), JSON.stringify({ port: (server.address() as any).port, hookSecret: 'x' }));
    r = await run(script, ['Stop'], { MANYDECK_HOME: mdHome }, '{}');
    server.closeAllConnections?.();
    server.close();
    expect(r.code).toBe(0);
    expect(r.out).toBe('');
    expect(r.ms).toBeLessThan(1600);
  });

  it('works when stdin is never closed (does not hang)', async () => {
    const script = await ensureHookScript(mdHome);
    const t0 = Date.now();
    const child = spawn(process.execPath, [script, 'Stop'], { env: { PATH: process.env.PATH ?? '', MANYDECK_HOME: mdHome }, stdio: ['pipe', 'ignore', 'ignore'] });
    const code = await new Promise((r) => child.on('close', r));
    expect(code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(1600);
  });
});
