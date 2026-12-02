import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeHarness, type Harness } from './helpers.js';
import { SECRET_KEY, maskEnv } from '../../src/server/profiles.js';
import { isTerminalReport } from '../../src/server/sessions/manager.js';

describe('secrets in discovered profiles', () => {
  let h: Harness;
  const root = mkdtempSync(join(tmpdir(), 'mdsecret-'));
  const cfgFile = (): string => readFileSync(join(h.mdHome, 'config.json'), 'utf8');
  const flush = async (): Promise<void> => {
    h.srv.config.flush();
  };

  beforeAll(async () => {
    mkdirSync(join(root, 'home'), { recursive: true });
    writeFileSync(
      join(root, 'home', '.zshrc'),
      "alias claude-keyed='ANTHROPIC_API_KEY=sk-ant-TOPSECRET CLAUDE_CONFIG_DIR=$HOME/.claude-keyed OTHER=visible claude'\n",
    );
    // a legacy config.json (older builds persisted the merged profile, env included)
    mkdirSync(join(root, 'mdhome'), { recursive: true });
    writeFileSync(
      join(root, 'mdhome', 'config.json'),
      JSON.stringify({
        profiles: [{ id: 'claude-keyed', name: 'Legacy name', tool: 'claude', command: 'claude', args: [], env: { ANTHROPIC_API_KEY: 'sk-ant-TOPSECRET', OTHER: 'edited', CLAUDE_CONFIG_DIR: '/x' }, color: '#abcdef', source: 'alias' }],
      }),
    );
    h = await makeHarness('pty', { tmpRoot: root });
  });
  afterAll(async () => {
    await h.cleanup();
  });

  it('masks secret-looking env values in AppState and in REST responses, keeps the others', async () => {
    const st = await h.get('/api/state');
    const p = st.profiles.find((x: { id: string }) => x.id === 'claude-keyed');
    expect(p).toBeTruthy();
    expect(p.env.ANTHROPIC_API_KEY).toBe('••••');
    expect(JSON.stringify(st)).not.toContain('TOPSECRET');
    const r = await h.api('POST', '/api/profiles/rescan');
    expect(JSON.stringify(r.body)).not.toContain('TOPSECRET');
    const patched = await h.api('PATCH', '/api/profiles/claude-keyed', { color: '#112233' });
    expect(JSON.stringify(patched.body)).not.toContain('TOPSECRET');
  });

  it('never writes discovered env (API keys) to config.json, even a legacy one; migrates to overrides only', async () => {
    await h.api('POST', '/api/profiles/rescan');
    await flush();
    const cfg = cfgFile();
    expect(cfg).not.toContain('TOPSECRET');
    expect(cfg).not.toContain('ANTHROPIC_API_KEY');
    const stored = JSON.parse(cfg).profiles.find((x: { id: string }) => x.id === 'claude-keyed');
    expect(stored.env).toBeUndefined();
    expect(stored.name).toBe('Legacy name'); // user override kept
    expect(stored.color).toBe('#112233'); // (patched in the previous test; legacy value was #abcdef)
    // user edited OTHER=visible -> edited : kept as a diff
    expect(stored.envSet).toEqual({ OTHER: 'edited', CLAUDE_CONFIG_DIR: '/x' });
  });

  it('PATCH leaving the mask keeps the real value; the diff stays secret-free; real value reaches the session env', async () => {
    const before = (await h.get('/api/state')).profiles.find((x: { id: string }) => x.id === 'claude-keyed');
    const r = await h.api('PATCH', '/api/profiles/claude-keyed', { env: { ...before.env, ADDED: '1' } });
    expect(r.status).toBe(200);
    expect(r.body.env.ANTHROPIC_API_KEY).toBe('••••');
    expect(r.body.env.ADDED).toBe('1');
    await flush();
    expect(cfgFile()).not.toContain('TOPSECRET');
    expect(JSON.parse(cfgFile()).profiles.find((x: { id: string }) => x.id === 'claude-keyed').envSet).toMatchObject({ ADDED: '1' });
    // the internal (unmasked) profile still has the real key
    expect(h.srv.profiles.get('claude-keyed')!.env.ANTHROPIC_API_KEY).toBe('sk-ant-TOPSECRET');
    // overwriting with a new value replaces it (and is then persisted as the user's own override)
    const r2 = await h.api('PATCH', '/api/profiles/claude-keyed', { env: { ...before.env, ANTHROPIC_API_KEY: 'sk-new' } });
    expect(r2.body.env.ANTHROPIC_API_KEY).toBe('••••');
    expect(h.srv.profiles.get('claude-keyed')!.env.ANTHROPIC_API_KEY).toBe('sk-new');
  });

  it('removing an env key is stored as envUnset and survives a restart without the discovered key leaking', async () => {
    const cur = h.srv.profiles.get('claude-keyed')!;
    const env = { ...cur.env };
    delete env.OTHER;
    await h.api('PATCH', '/api/profiles/claude-keyed', { env });
    await flush();
    await h.restart();
    const after = h.srv.profiles.get('claude-keyed')!;
    expect(after.env.OTHER).toBeUndefined();
    expect(after.name).toBe('Legacy name');
    expect(cfgFile()).not.toContain('TOPSECRET');
  });

  it('maskEnv / SECRET_KEY', () => {
    for (const k of ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'my_secret', 'DB_PASSWORD', 'OPENAI_AUTH', 'apikey'.toUpperCase()]) expect(SECRET_KEY.test(k)).toBe(true);
    expect(maskEnv({ A_KEY: 'x', EMPTY_TOKEN: '', CLAUDE_CONFIG_DIR: '/d' })).toEqual({ A_KEY: '••••', EMPTY_TOKEN: '', CLAUDE_CONFIG_DIR: '/d' });
  });
});

describe('terminal self-replies are not keystrokes', () => {
  it('recognises DA / CPR / focus / OSC replies but not typing', () => {
    for (const s of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[I', '\x1b[O', '\x1b[?1;2c\x1b[>0;276;0c', '\x1b]11;rgb:0e0e/1111/1616\x1b\\']) expect(isTerminalReport(s)).toBe(true);
    for (const s of ['a', '\r', '\x1b', '\x1b[A', 'echo\r', '\x1b[?1;2cx', '']) expect(isTerminalReport(s)).toBe(false);
  });
});
