import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverProfiles, mergeProfiles } from '../../src/core/index.js';
import type { Profile } from '../../src/shared/types.js';
import { rmrf, tmpDir, writeFile } from './helpers.js';

let home: string;
beforeEach(async () => {
  home = await tmpDir();
});
afterEach(async () => {
  await rmrf(home);
});

const emptyEnv = (extra: Record<string, string> = {}) => ({ PATH: '', ...extra });
const find = (ps: Profile[], id: string) => ps.find((p) => p.id === id);

async function makeClaudeDir(name: string, withSettings = true) {
  const dir = path.join(home, name);
  if (withSettings) await writeFile(path.join(dir, 'settings.json'), '{}');
  else await fs.mkdir(dir, { recursive: true });
  return dir;
}

describe('discoverProfiles: aliases', () => {
  it('parses simple env alias', async () => {
    await writeFile(path.join(home, '.zshrc'), `alias claude-office='CLAUDE_CONFIG_DIR=~/.claude-office claude'\n`);
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const p = find(ps, 'claude-office')!;
    expect(p).toBeTruthy();
    expect(p.name).toBe('Claude Office');
    expect(p.tool).toBe('claude');
    expect(p.source).toBe('alias');
    expect(p.aliasName).toBe('claude-office');
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-office'));
    expect(p.configDir).toBe(path.join(home, '.claude-office'));
    expect(p.args).toEqual([]);
    expect(p.color).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it('parses env + args alias with $HOME and double quotes', async () => {
    await writeFile(
      path.join(home, '.bashrc'),
      `alias co="env CLAUDE_CONFIG_DIR=$HOME/.claude-office claude --dangerously-skip-permissions"\n`,
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const p = find(ps, 'co')!;
    expect(p.args).toEqual(['--dangerously-skip-permissions']);
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-office'));
    expect(p.name).toBe('Claude Office');
  });

  it('expands ${HOME} and ignores commented lines', async () => {
    await writeFile(
      path.join(home, '.bashrc'),
      `# alias claude-ghost='CLAUDE_CONFIG_DIR=~/.ghost claude'\nalias claude-x='CLAUDE_CONFIG_DIR=\${HOME}/.claude-x claude' # trailing comment\n`,
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(find(ps, 'claude-ghost')).toBeUndefined();
    expect(find(ps, 'claude-x')!.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-x'));
  });

  it('handles several aliases per line and codex/gemini', async () => {
    await writeFile(
      path.join(home, '.bash_aliases'),
      `alias cx='CODEX_HOME=~/.codex-work codex' gm=gemini\nalias cc=claude\n`,
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(find(ps, 'cx')!.tool).toBe('codex');
    expect(find(ps, 'cx')!.env.CODEX_HOME).toBe(path.join(home, '.codex-work'));
    expect(find(ps, 'gm')!.tool).toBe('gemini');
    expect(find(ps, 'cc')!.tool).toBe('claude');
  });

  it('ignores aliases that do not run a known tool', async () => {
    await writeFile(path.join(home, '.bashrc'), `alias ll='ls -la'\nalias g=git\n`);
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(ps).toEqual([]);
  });
});

describe('discoverProfiles: functions', () => {
  it('single-line bash function', async () => {
    await writeFile(path.join(home, '.bashrc'), `claude-office() { CLAUDE_CONFIG_DIR=~/.claude-office claude "$@"; }\n`);
    const p = find(await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' }), 'claude-office')!;
    expect(p.source).toBe('function');
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-office'));
    expect(p.args).toEqual([]);
  });

  it('multi-line function with export and function keyword', async () => {
    await writeFile(
      path.join(home, '.zshrc'),
      [
        'function claude-studio {',
        '  # use the studio account',
        '  export CLAUDE_CONFIG_DIR="$HOME/.claude-studio"',
        '  claude --model opus "$@"',
        '}',
        '',
        'claude-personal ()',
        '{',
        '  CLAUDE_CONFIG_DIR=${HOME}/.claude-personal command claude "$@"',
        '}',
      ].join('\n'),
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const t = find(ps, 'claude-studio')!;
    expect(t.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-studio'));
    expect(t.args).toEqual(['--model', 'opus']);
    expect(t.name).toBe('Claude Studio');
    const pp = find(ps, 'claude-personal')!;
    expect(pp.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-personal'));
  });

  it('function with export; claude on one line (semicolon form)', async () => {
    await writeFile(path.join(home, '.bashrc'), `function cl() { export CLAUDE_CONFIG_DIR=~/.claude-semi; claude "$@"; }\n`);
    const p = find(await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' }), 'cl')!;
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-semi'));
  });

  it('does not treat braces inside strings as function end', async () => {
    await writeFile(
      path.join(home, '.bashrc'),
      `cw() {\n  echo "}"\n  CLAUDE_CONFIG_DIR=~/.claude-w claude "$@"\n}\n`,
    );
    expect(find(await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' }), 'cw')!.env.CLAUDE_CONFIG_DIR).toBe(
      path.join(home, '.claude-w'),
    );
  });
});

describe('discoverProfiles: fish', () => {
  it('alias, function with set -x, and functions/*.fish', async () => {
    await writeFile(
      path.join(home, '.config/fish/config.fish'),
      [
        `alias claude-office 'env CLAUDE_CONFIG_DIR=$HOME/.claude-office claude'`,
        `alias cxw="CODEX_HOME=~/.codex-w codex"`,
        `function claude-lab`,
        `    set -x CLAUDE_CONFIG_DIR $HOME/.claude-lab`,
        `    claude $argv`,
        `end`,
        `function claude-inline; set -gx CLAUDE_CONFIG_DIR ~/.claude-inline; claude $argv; end`,
      ].join('\n'),
    );
    await writeFile(
      path.join(home, '.config/fish/functions/claude-fn.fish'),
      `function claude-fn --description 'x'\n  env CLAUDE_CONFIG_DIR=~/.claude-fn claude --verbose $argv\nend\n`,
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(find(ps, 'claude-office')!.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-office'));
    expect(find(ps, 'cxw')!.env.CODEX_HOME).toBe(path.join(home, '.codex-w'));
    expect(find(ps, 'claude-lab')!.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-lab'));
    expect(find(ps, 'claude-inline')!.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-inline'));
    const fn = find(ps, 'claude-fn')!;
    expect(fn.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-fn'));
    expect(fn.args).toEqual(['--verbose']);
  });
});

describe('discoverProfiles: PowerShell', () => {
  it('function with $env: assignment and Set-Alias', async () => {
    await writeFile(
      path.join(home, 'Documents/PowerShell/Microsoft.PowerShell_profile.ps1'),
      [
        '# profile',
        'function claude-office { $env:CLAUDE_CONFIG_DIR="$HOME\\.claude-office"; claude @args }',
        'function claude-tel {',
        '  $env:CLAUDE_CONFIG_DIR = "$env:USERPROFILE\\.claude-tel"',
        '  & claude --verbose @args',
        '}',
        'Set-Alias -Name cg -Value gemini',
        '<# block',
        'function claude-hidden { $env:CLAUDE_CONFIG_DIR="x"; claude @args }',
        '#>',
      ].join('\r\n'),
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'win32' });
    const o = find(ps, 'claude-office')!;
    expect(o.env.CLAUDE_CONFIG_DIR!.replace(/\\/g, '/')).toBe(path.join(home, '.claude-office').replace(/\\/g, '/'));
    expect(o.source).toBe('function');
    const t = find(ps, 'claude-tel')!;
    expect(t.args).toEqual(['--verbose']);
    expect(t.env.CLAUDE_CONFIG_DIR!.replace(/\\/g, '/')).toBe(path.join(home, '.claude-tel').replace(/\\/g, '/'));
    expect(find(ps, 'cg')!.tool).toBe('gemini');
    expect(find(ps, 'claude-hidden')).toBeUndefined();
  });
});

describe('discoverProfiles: source includes', () => {
  it('follows one level of source, not two', async () => {
    await writeFile(path.join(home, '.zshrc'), `[ -f ~/.my_aliases ] && source ~/.my_aliases\n`);
    await writeFile(path.join(home, '.my_aliases'), `alias claude-inc='CLAUDE_CONFIG_DIR=~/.claude-inc claude'\n. ~/.deeper\n`);
    await writeFile(path.join(home, '.deeper'), `alias claude-deep='CLAUDE_CONFIG_DIR=~/.claude-deep claude'\n`);
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(find(ps, 'claude-inc')).toBeTruthy();
    expect(find(ps, 'claude-deep')).toBeUndefined();
  });

  it('supports $HOME paths, if-blocks and globs', async () => {
    await writeFile(path.join(home, '.bashrc'), `if [ -f "$HOME/.aliases" ]; then\n  . "$HOME/.aliases"\nfi\nsource ~/.zsh.d/*.zsh\n`);
    await writeFile(path.join(home, '.aliases'), `alias ca='CLAUDE_CONFIG_DIR=~/.claude-a claude'\n`);
    await writeFile(path.join(home, '.zsh.d/b.zsh'), `alias cb='CLAUDE_CONFIG_DIR=~/.claude-b claude'\n`);
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(find(ps, 'ca')).toBeTruthy();
    expect(find(ps, 'cb')).toBeTruthy();
  });
});

// Unix PATH semantics (':' separator, executable bit) cannot be simulated on a Windows filesystem;
// the win32 lookups have their own tests below.
const onWindows = process.platform === 'win32';

describe('discoverProfiles: PATH tools, wrapper scripts, config dirs', () => {
  it.skipIf(onWindows)('finds tools on PATH', async () => {
    const bin = path.join(home, 'bin');
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', 0o755);
    await writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', 0o755);
    await writeFile(path.join(bin, 'gemini'), 'x', 0o644); // not executable
    const ps = await discoverProfiles({ home, env: { PATH: bin }, platform: 'linux' });
    const c = find(ps, 'claude')!;
    expect(c.source).toBe('path');
    expect(c.command).toBe(path.join(bin, 'claude'));
    expect(c.name).toBe('Claude');
    expect(c.configDir).toBe(path.join(home, '.claude'));
    expect(find(ps, 'codex')).toBeTruthy();
    expect(find(ps, 'gemini')).toBeUndefined();
  });

  it('resolves PATHEXT on windows with case-insensitive env names', async () => {
    const bin = path.join(home, 'npm');
    await writeFile(path.join(bin, 'claude.cmd'), '@echo off\r\n');
    await writeFile(path.join(bin, 'codex.ps1'), 'x');
    const ps = await discoverProfiles({
      home,
      env: { Path: bin, PathExt: '.COM;.EXE;.BAT;.CMD' },
      platform: 'win32',
    });
    expect(find(ps, 'claude')!.command).toBe(path.join(bin, 'claude.cmd'));
    expect(find(ps, 'codex')!.command).toBe(path.join(bin, 'codex.ps1'));
  });

  it.skipIf(onWindows)('detects wrapper scripts with env', async () => {
    const bin = path.join(home, 'bin');
    await writeFile(
      path.join(bin, 'claude-work'),
      '#!/usr/bin/env bash\nexport CLAUDE_CONFIG_DIR="$HOME/.claude-work"\nexec claude --verbose "$@"\n',
      0o755,
    );
    await writeFile(path.join(bin, 'unrelated'), '#!/bin/sh\necho hi\n', 0o755);
    await writeFile(path.join(bin, 'node-thing'), '#!/usr/bin/env node\nconsole.log("claude")\n', 0o755);
    const ps = await discoverProfiles({ home, env: { PATH: bin }, platform: 'linux' });
    const p = find(ps, 'claude-work')!;
    expect(p.source).toBe('script');
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-work'));
    expect(p.args).toEqual(['--verbose']);
    expect(p.command).toBe(path.join(bin, 'claude-work'));
    expect(find(ps, 'unrelated')).toBeUndefined();
    expect(find(ps, 'node-thing')).toBeUndefined();
  });

  it('detects .cmd wrapper on windows', async () => {
    const bin = path.join(home, 'bin');
    await writeFile(path.join(bin, 'cl-office.cmd'), '@echo off\r\nset "CLAUDE_CONFIG_DIR=%USERPROFILE%\\.claude-office"\r\nclaude %*\r\n');
    const ps = await discoverProfiles({ home, env: { PATH: bin }, platform: 'win32' });
    const p = find(ps, 'cl-office')!;
    expect(p.env.CLAUDE_CONFIG_DIR!.replace(/\\/g, '/')).toBe(path.join(home, '.claude-office').replace(/\\/g, '/'));
  });

  it('finds bare config dirs that look real and skips others', async () => {
    await makeClaudeDir('.claude-personal');
    await makeClaudeDir('.claude-empty', false);
    await fs.mkdir(path.join(home, '.claude-proj/projects'), { recursive: true });
    await writeFile(path.join(home, '.codex-alt/auth.json'), '{}');
    await writeFile(path.join(home, '.config/claude-x/settings.json'), '{}');
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const p = find(ps, 'claude-personal')!;
    expect(p.source).toBe('config-dir');
    expect(p.name).toBe('Claude Personal');
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-personal'));
    expect(find(ps, 'claude-empty')).toBeUndefined();
    expect(find(ps, 'claude-proj')).toBeTruthy();
    expect(find(ps, 'codex-alt')!.env.CODEX_HOME).toBe(path.join(home, '.codex-alt'));
    expect(find(ps, 'claude-x')).toBeTruthy();
  });

  it('does not duplicate config dirs already covered by an alias or default tool', async () => {
    const bin = path.join(home, 'bin');
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n', 0o755);
    await makeClaudeDir('.claude');
    await makeClaudeDir('.claude-office');
    await writeFile(path.join(home, '.zshrc'), `alias co="env CLAUDE_CONFIG_DIR=$HOME/.claude-office claude --dangerously-skip-permissions"\n`);
    const ps = await discoverProfiles({ home, env: { PATH: bin }, platform: 'linux' });
    expect(ps.map((p) => p.id).sort()).toEqual(['claude', 'co']);
  });

  it('keeps alias + config dir distinct when both are real and distinct names collide', async () => {
    await makeClaudeDir('.claude-office');
    await writeFile(
      path.join(home, '.zshrc'),
      `alias claude-office='CLAUDE_CONFIG_DIR=~/.claude-office claude'\nalias co='CLAUDE_CONFIG_DIR=~/.claude-office claude --yolo'\n`,
    );
    const ps = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(ps.map((p) => p.id).sort()).toEqual(['claude-office', 'co']);
    const names = ps.map((p) => p.name);
    expect(new Set(names).size).toBe(2);
  });

  it.skipIf(onWindows)('uses file-level export of CLAUDE_CONFIG_DIR for the default claude', async () => {
    const bin = path.join(home, 'bin');
    await writeFile(path.join(bin, 'claude'), '#!/bin/sh\n', 0o755);
    await writeFile(path.join(home, '.zshrc'), `export CLAUDE_CONFIG_DIR=$HOME/.claude-main\n`);
    const p = find(await discoverProfiles({ home, env: { PATH: bin }, platform: 'linux' }), 'claude')!;
    expect(p.configDir).toBe(path.join(home, '.claude-main'));
    expect(p.env.CLAUDE_CONFIG_DIR).toBe(path.join(home, '.claude-main'));
  });

  it('is stable: same input gives identical ids/colors', async () => {
    await writeFile(path.join(home, '.zshrc'), `alias claude-office='CLAUDE_CONFIG_DIR=~/.claude-office claude'\n`);
    const a = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const b = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(a).toEqual(b);
  });

  it('never executes shell code', async () => {
    const marker = path.join(home, 'pwned');
    await writeFile(
      path.join(home, '.bashrc'),
      `alias evil='CLAUDE_CONFIG_DIR=$(touch ${marker}) claude'\nclaude-evil() { touch ${marker}; claude; }\n`,
    );
    await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    await expect(fs.stat(marker)).rejects.toThrow();
  });
});

describe('mergeProfiles', () => {
  const base = (over: Partial<Profile>): Profile => ({
    id: 'claude-office', name: 'Claude Office', tool: 'claude', command: 'claude', args: [], env: {}, color: '#111111', source: 'alias', ...over,
  });
  it('saved edits win, hidden flag kept, new discovered added, manual kept', () => {
    const discovered = [base({}), base({ id: 'codex', name: 'Codex', tool: 'codex' })];
    const saved = [
      base({ name: 'Office!', color: '#ff0000', hidden: true, env: { A: '1' } }),
      base({ id: 'manual-1', name: 'Mine', source: 'manual' }),
    ];
    const merged = mergeProfiles(discovered, saved);
    expect(merged.map((p) => p.id)).toEqual(['claude-office', 'codex', 'manual-1']);
    expect(merged[0]).toMatchObject({ name: 'Office!', color: '#ff0000', hidden: true, env: { A: '1' } });
    expect(merged[1]!.name).toBe('Codex');
  });
  it('fills gaps in saved profiles from discovery', () => {
    const d = base({ configDir: '/x/.claude-office' });
    const s = base({ name: 'Custom' });
    expect(mergeProfiles([d], [s])[0]!.configDir).toBe('/x/.claude-office');
  });
});

describe('discoverProfiles: colours', () => {
  it('gives every profile a distinct colour while palette entries remain (hash collisions are resolved), stably', async () => {
    const names = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
    await writeFile(path.join(home, '.zshrc'), names.map((n) => `alias claude-${n}='CLAUDE_CONFIG_DIR=~/.claude-${n} claude'`).join('\n') + '\n');
    const a = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    const b = await discoverProfiles({ home, env: emptyEnv(), platform: 'linux' });
    expect(a.length).toBe(10);
    expect(new Set(a.map((p) => p.color)).size).toBe(10);
    expect(a.map((p) => p.color)).toEqual(b.map((p) => p.color));
  });
});
