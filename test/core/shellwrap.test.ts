import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installShellWrap, shellWrapInstalled, uninstallShellWrap } from '../../src/core/index.js';
import type { Profile } from '../../src/shared/types.js';
import { rmrf, tmpDir, writeFile } from './helpers.js';

let home: string;
let mdHome: string;
beforeEach(async () => {
  home = await tmpDir();
  mdHome = path.join(home, '.manydeck');
});
afterEach(async () => {
  await rmrf(home);
});

const prof = (over: Partial<Profile>): Profile => ({
  id: 'claude-office', name: 'Claude Office', tool: 'claude', command: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: '/h/.claude-office' },
  aliasName: 'claude-office', color: '#fff', source: 'alias', ...over,
});
const profiles: Profile[] = [
  prof({}),
  prof({ id: 'co', name: 'Co', aliasName: 'co', args: ['--dangerously-skip-permissions'] }),
  prof({ id: 'claude', name: 'Claude', aliasName: 'claude', env: {}, source: 'path', command: '/usr/local/bin/claude' }),
  prof({ id: 'cx', name: 'Cx', tool: 'codex', aliasName: 'cx', env: { CODEX_HOME: "/h/it's here" }, command: 'codex' }),
  prof({ id: 'hidden', aliasName: 'hid', hidden: true }),
  prof({ id: 'cfg', aliasName: undefined, source: 'config-dir' }),
  prof({ id: 'bad', aliasName: 'bad name; rm -rf /' }),
];

const RC_BASH = '# my bashrc\nalias ll="ls -la"\nexport FOO=1\n';
const RC_ZSH = '# zshrc\nalias claude-office="CLAUDE_CONFIG_DIR=~/.x claude"\n';

async function seedRcs() {
  await writeFile(path.join(home, '.bashrc'), RC_BASH);
  await writeFile(path.join(home, '.zshrc'), RC_ZSH);
  await writeFile(path.join(home, '.config/fish/config.fish'), 'set -x A 1');
  await writeFile(path.join(home, 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1'), '# ps\r\nSet-Alias a b\r\n');
}
const read = (...p: string[]) => fs.readFile(path.join(home, ...p), 'utf8');

describe('installShellWrap / uninstallShellWrap', () => {
  it('writes init files, adds marked block at the END of existing rc files only', async () => {
    await seedRcs();
    const r = await installShellWrap(profiles, { home, mdHome, platform: 'linux' });
    expect(r.files).toEqual(
      expect.arrayContaining([
        path.join(mdHome, 'shell-init.sh'),
        path.join(mdHome, 'shell-init.fish'),
        path.join(mdHome, 'shell-init.ps1'),
        path.join(home, '.bashrc'),
        path.join(home, '.zshrc'),
        path.join(home, '.config/fish/config.fish'),
        path.join(home, 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1'),
      ]),
    );
    const bashrc = await read('.bashrc');
    expect(bashrc.startsWith(RC_BASH)).toBe(true);
    expect(bashrc.trimEnd().endsWith('# <<< manydeck <<<')).toBe(true);
    expect(bashrc).toContain('# >>> manydeck >>>');
    const fwd = (p: string): string => p.replace(/\\/g, '/'); // rc lines use forward slashes on Windows
    expect(bashrc).toContain(`. '${fwd(path.join(mdHome, 'shell-init.sh'))}'`);
    expect(await read('.config/fish/config.fish')).toContain(`source '${path.join(mdHome, 'shell-init.fish').replace(/\\/g, '\\\\')}'`); // fish quoting doubles backslashes
    const ps = await read('Documents/PowerShell/Microsoft.PowerShell_profile.ps1');
    expect(ps).toContain('\r\n# >>> manydeck >>>\r\n');
    expect(ps).toContain('shell-init.ps1');
    expect(await shellWrapInstalled({ home })).toBe(true);
  });

  it('never creates rc files that do not exist', async () => {
    await writeFile(path.join(home, '.zshrc'), RC_ZSH);
    await installShellWrap(profiles, { home, mdHome, platform: 'linux' });
    for (const f of ['.bashrc', '.bash_profile', '.profile', '.config/fish/config.fish', 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1']) {
      await expect(fs.stat(path.join(home, f))).rejects.toThrow();
    }
    expect(await read('.zshrc')).toContain('# >>> manydeck >>>');
  });

  it('is idempotent', async () => {
    await seedRcs();
    await installShellWrap(profiles, { home, mdHome, platform: 'linux' });
    const snap = await Promise.all(['.bashrc', '.zshrc'].map((f) => read(f)));
    const r2 = await installShellWrap(profiles, { home, mdHome, platform: 'linux' });
    expect(r2.files).toEqual([]);
    expect(await Promise.all(['.bashrc', '.zshrc'].map((f) => read(f)))).toEqual(snap);
    expect((await read('.bashrc')).match(/>>> manydeck >>>/g)).toHaveLength(1);
  });

  it('round trip leaves rc files byte-identical (LF, CRLF, no trailing newline, empty)', async () => {
    const variants: Record<string, string> = {
      '.bashrc': 'a=1\nb=2\n',
      '.zshrc': 'no trailing newline',
      '.bash_profile': '',
      '.config/fish/config.fish': 'x\r\ny\r\n',
      'Documents/PowerShell/Microsoft.PowerShell_profile.ps1': '\n\n',
    };
    for (const [f, c] of Object.entries(variants)) await writeFile(path.join(home, f), c);
    await installShellWrap(profiles, { home, mdHome, platform: 'darwin' });
    for (const f of Object.keys(variants)) expect(await read(f)).toContain('manydeck >>>');
    const u = await uninstallShellWrap({ home, mdHome, platform: 'linux' });
    expect(u.files.length).toBeGreaterThanOrEqual(5);
    for (const [f, c] of Object.entries(variants)) expect(await read(f), f).toBe(c);
    await expect(fs.stat(path.join(mdHome, 'shell-init.sh'))).rejects.toThrow();
    expect(await shellWrapInstalled({ home })).toBe(false);
    // second uninstall is a no-op
    expect((await uninstallShellWrap({ home, mdHome })).files).toEqual([]);
  });

  it('moves the block to the end if the user added lines after it, and uninstall keeps those lines', async () => {
    await writeFile(path.join(home, '.bashrc'), RC_BASH);
    await installShellWrap(profiles, { home, mdHome });
    await fs.appendFile(path.join(home, '.bashrc'), 'alias later=1\n');
    await installShellWrap(profiles, { home, mdHome });
    const text = await read('.bashrc');
    expect(text.trimEnd().endsWith('# <<< manydeck <<<')).toBe(true);
    expect(text).toContain('alias later=1');
    await uninstallShellWrap({ home, mdHome });
    expect(await read('.bashrc')).toBe(RC_BASH + 'alias later=1\n');
  });

  it('backs up an rc file before the first edit only', async () => {
    await writeFile(path.join(home, '.bashrc'), RC_BASH);
    await installShellWrap(profiles, { home, mdHome });
    const backups = (await fs.readdir(home)).filter((n) => n.startsWith('.bashrc.manydeck-backup-'));
    expect(backups).toHaveLength(1);
    expect(await fs.readFile(path.join(home, backups[0]!), 'utf8')).toBe(RC_BASH);
    await installShellWrap([prof({ id: 'zzz', aliasName: 'zzz' })], { home, mdHome });
    expect((await fs.readdir(home)).filter((n) => n.startsWith('.bashrc.manydeck-backup-'))).toHaveLength(1);
  });

  it('writes through symlinked rc files instead of replacing the link', async () => {
    const real = path.join(home, 'dotfiles', 'bashrc');
    await writeFile(real, RC_BASH);
    await fs.symlink(real, path.join(home, '.bashrc'));
    await installShellWrap(profiles, { home, mdHome });
    expect((await fs.lstat(path.join(home, '.bashrc'))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(real, 'utf8')).toContain('manydeck >>>');
    await uninstallShellWrap({ home, mdHome });
    expect(await fs.readFile(real, 'utf8')).toBe(RC_BASH);
  });

  it('skips hidden, nameless and unsafe-named profiles', async () => {
    await installShellWrap(profiles, { home, mdHome });
    const sh = await fs.readFile(path.join(mdHome, 'shell-init.sh'), 'utf8');
    expect(sh).toContain('claude-office() {');
    expect(sh).toContain('co() {');
    expect(sh).toContain('\nclaude() {');
    expect(sh).not.toContain('hid()');
    expect(sh).not.toContain('rm -rf');
    expect(sh).not.toContain('cfg()');
  });

  it('renders valid bash/sh syntax with correct quoting', async () => {
    await installShellWrap(profiles, { home, mdHome });
    const f = path.join(mdHome, 'shell-init.sh');
    const r = spawnSync('bash', ['-n', f]);
    expect(r.status, r.stderr.toString()).toBe(0);
    const sh = await fs.readFile(f, 'utf8');
    expect(sh).toContain(`'CODEX_HOME=/h/it'\\''s here'`);
    expect(sh).toContain("command '/usr/local/bin/claude' \"$@\"");
    expect(sh).toContain("env 'CLAUDE_CONFIG_DIR=/h/.claude-office' 'claude' '--dangerously-skip-permissions' \"$@\"");
  });

  it('fish and powershell inits reference the same names and fall back to the original', async () => {
    await installShellWrap(profiles, { home, mdHome });
    const fish = await fs.readFile(path.join(mdHome, 'shell-init.fish'), 'utf8');
    expect(fish).toContain("function claude-office --description 'manydeck wrapper'");
    expect(fish).toContain('manydeck run claude-office -- $argv');
    expect(fish).toContain("env 'CLAUDE_CONFIG_DIR=/h/.claude-office' 'claude' $argv");
    expect(fish).toContain("env 'CODEX_HOME=/h/it\\'s here' 'codex' $argv");
    const ps = await fs.readFile(path.join(mdHome, 'shell-init.ps1'), 'utf8');
    expect(ps).toContain('function claude-office {');
    expect(ps).toContain("& manydeck run 'claude-office' -- @args");
    expect(ps).toContain("@{ 'CLAUDE_CONFIG_DIR' = '/h/.claude-office' }");
    expect(ps).toContain("it''s here'");
    expect(ps).toContain('Get-Command $Name -CommandType Application,ExternalScript');
    expect(ps).toContain('IsOutputRedirected');
  });
});

describe('generated bash wrapper behaviour (real bash)', () => {
  async function setup() {
    const bin = path.join(home, 'bin');
    const log = path.join(home, 'calls.log');
    await writeFile(path.join(bin, 'claude'), `#!/bin/sh\necho "REAL claude cfg=\${CLAUDE_CONFIG_DIR:-none} args=$*" >> "${log}"\n`, 0o755);
    await writeFile(path.join(bin, 'manydeck'), `#!/bin/sh\necho "MANYDECK $*" >> "${log}"\n`, 0o755);
    const withBin = prof({ command: path.join(bin, 'claude') });
    await installShellWrap([withBin, prof({ id: 'claude', aliasName: 'claude', env: {}, source: 'path', command: path.join(bin, 'claude') })], { home, mdHome });
    return { bin, log };
  }
  // run a bash snippet on a pty: BSD `script` (macOS) takes the command as argv, util-linux takes -c
  const scriptArgs = (snippet: string) =>
    process.platform === 'darwin'
      ? ['-q', '/dev/null', 'bash', '-c', snippet]
      : ['-qec', `bash -c "${snippet}"`, '/dev/null'];
  // BSD `script` fails on spawnSync's default socket stdin (tcgetattr), so give it /dev/null there
  const scriptStdio = process.platform === 'darwin' ? (['ignore', 'pipe', 'pipe'] as const) : undefined;
  const bash = (script: string, env: Record<string, string>) =>
    spawnSync('bash', ['-c', script], { env: { PATH: `${env.BIN}:${process.env.PATH}`, HOME: home, ...env }, encoding: 'utf8' });

  it('non-TTY: runs the original command with env and args, never manydeck', async () => {
    const { bin, log } = await setup();
    const r = bash(`. '${path.join(mdHome, 'shell-init.sh')}'; claude-office hello world; claude plain`, { BIN: bin });
    expect(r.status, r.stderr).toBe(0);
    const calls = await fs.readFile(log, 'utf8');
    expect(calls).toContain('REAL claude cfg=/h/.claude-office args=hello world');
    expect(calls).toContain('REAL claude cfg=none args=plain');
    expect(calls).not.toContain('MANYDECK');
  });

  it('does not recurse when the wrapper has the same name as the tool, and defeats a prior alias', async () => {
    const { bin, log } = await setup();
    const r = bash(`shopt -s expand_aliases; alias claude='echo aliased'; . '${path.join(mdHome, 'shell-init.sh')}'; claude x`, { BIN: bin });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('aliased');
    expect(await fs.readFile(log, 'utf8')).toContain('REAL claude cfg=none args=x');
  });

  it('inside a manydeck session (MANYDECK_SESSION_ID set) runs the original', async () => {
    const { bin, log } = await setup();
    bash(`. '${path.join(mdHome, 'shell-init.sh')}'; claude-office a`, { BIN: bin, MANYDECK_SESSION_ID: 'abc' });
    expect(await fs.readFile(log, 'utf8')).not.toContain('MANYDECK');
  });

  it('on a TTY with manydeck available it delegates to `manydeck run <id> -- args`', async () => {
    const { bin, log } = await setup();
    const have = spawnSync('script', ['--version']);
    if (have.error) return; // `script` unavailable: skip
    const init = path.join(mdHome, 'shell-init.sh');
    const r = spawnSync('script', scriptArgs(`. '${init}'; claude-office one 'two words'; claude -p hi; claude mcp list`), {
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, TERM: 'dumb' },
      encoding: 'utf8',
      timeout: 15000,
      stdio: scriptStdio,
    });
    expect(r.status, r.stderr).toBe(0);
    const calls = await fs.readFile(log, 'utf8');
    expect(calls).toContain('MANYDECK run claude-office -- one two words');
    // non-interactive invocations bypass the wrapper
    expect(calls).toContain('REAL claude cfg=none args=-p hi');
    expect(calls).toContain('REAL claude cfg=none args=mcp list');
  });

  it('without manydeck on PATH it falls back even on a TTY', async () => {
    const bin = path.join(home, 'bin2');
    const log = path.join(home, 'calls2.log');
    await writeFile(path.join(bin, 'claude'), `#!/bin/sh\necho "REAL $*" >> "${log}"\n`, 0o755);
    await installShellWrap([prof({ command: path.join(bin, 'claude') })], { home, mdHome });
    const have = spawnSync('script', ['--version']);
    if (have.error) return;
    const init = path.join(mdHome, 'shell-init.sh');
    spawnSync('script', scriptArgs(`. '${init}'; claude-office z`), {
      env: { PATH: '/usr/bin:/bin', HOME: home, TERM: 'dumb' }, encoding: 'utf8', timeout: 15000, stdio: scriptStdio,
    });
    expect(await fs.readFile(log, 'utf8')).toContain('REAL z');
  });
});
