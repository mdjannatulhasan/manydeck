import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSpawn, discoveryEnvFor, gitBranch, resolveCommand, tokenEquals, slugify } from '../../src/server/util.js';
import { SessionLog, readLogLines } from '../../src/server/logs.js';

describe('command resolution and spawn plans', () => {
  it('resolves via PATH and PATHEXT (win32 semantics)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mdutil-'));
    try {
      writeFileSync(join(dir, 'tool.CMD'), '@echo off');
      writeFileSync(join(dir, 'other.EXE'), '');
      const env = { PATH: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(resolveCommand('tool', { env, platform: 'win32' })).toBe(join(dir, 'tool.CMD'));
      expect(resolveCommand('other', { env, platform: 'win32' })).toBe(join(dir, 'other.EXE'));
      expect(resolveCommand('missing', { env, platform: 'win32' })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolves executables on posix and ignores non-executable files', () => {
    if (process.platform === 'win32') return;
    const dir = mkdtempSync(join(tmpdir(), 'mdutil-'));
    try {
      writeFileSync(join(dir, 'runme'), '#!/bin/sh\n');
      chmodSync(join(dir, 'runme'), 0o755);
      writeFileSync(join(dir, 'plain'), 'x');
      chmodSync(join(dir, 'plain'), 0o644);
      expect(resolveCommand('runme', { env: { PATH: dir }, platform: 'linux' })).toBe(join(dir, 'runme'));
      expect(resolveCommand('plain', { env: { PATH: dir }, platform: 'linux' })).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs .cmd/.bat through cmd.exe /c and .ps1 through powershell on win32', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mdutil-'));
    try {
      writeFileSync(join(dir, 'agent.cmd'), '');
      writeFileSync(join(dir, 'agent2.ps1'), '');
      writeFileSync(join(dir, 'agent3.exe'), '');
      const env = { PATH: dir, PATHEXT: '.exe;.cmd;.ps1', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
      const cmd = buildSpawn('agent', ['--flag', 'two words'], { env, platform: 'win32' });
      expect(cmd.file).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(typeof cmd.args).toBe('string');
      expect(cmd.args as string).toMatch(/^\/d \/s \/c "/);
      expect(cmd.args as string).toContain('agent.cmd');
      expect(cmd.args as string).toContain('"two words"');
      const ps = buildSpawn('agent2.ps1', ['x'], { env, platform: 'win32' });
      expect(ps.file).toBe('powershell.exe');
      expect(ps.args).toEqual(['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'agent2.ps1'), 'x']);
      const exe = buildSpawn('agent3', ['y'], { env, platform: 'win32' });
      expect(exe).toEqual({ file: join(dir, 'agent3.exe'), args: ['y'] });
      expect(buildSpawn('whatever', ['a'], { env: { PATH: '' }, platform: 'linux' })).toEqual({ file: 'whatever', args: ['a'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('constant-time token compare and slugify', () => {
    expect(tokenEquals('abc', 'abc')).toBe(true);
    expect(tokenEquals('abc', 'abd')).toBe(false);
    expect(tokenEquals(undefined, 'abc')).toBe(false);
    expect(slugify('Claude Office!')).toBe('claude-office');
  });
});

describe('session log writer', () => {
  it('strips ANSI, handles carriage-return redraws and partial lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mdlog-'));
    try {
      const log = new SessionLog(join(dir, 'x.log'));
      log.write('\x1b[31mred\x1b[0m line\r\nprogress 10%\rprogress 100%\r\nprom');
      log.write('pt> ');
      log.flush();
      expect(readLogLines(log.file)).toEqual(['red line', 'progress 100%']);
      log.close();
      expect(readLogLines(log.file)).toEqual(['red line', 'progress 100%', 'prompt>']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('session log on Windows-style terminal output', () => {
  it('starts a new log line when the cursor is moved to the start of a row (ConPTY sends no newline)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mdlog-'));
    try {
      const log = new SessionLog(join(dir, 'w.log'));
      log.write('C:\\work>echo hello\x1b[4;1Hhello\x1b[5;1HC:\\work>');
      log.close();
      expect(readLogLines(log.file)).toEqual(['C:\\work>echo hello', 'hello', 'C:\\work>']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('discovery environment', () => {
  it('drops inherited config-dir variables only when MANYDECK_FAKE_HOME is set', () => {
    const real = { PATH: '/bin', CLAUDE_CONFIG_DIR: '/real/.claude-x', CODEX_HOME: '/real/.codex', GEMINI_CLI_HOME: '/real/g' };
    expect(discoveryEnvFor(real)).toBe(real);
    expect(discoveryEnvFor({ ...real, MANYDECK_FAKE_HOME: '/tmp/fake' })).toEqual({ PATH: '/bin', MANYDECK_FAKE_HOME: '/tmp/fake' });
  });
});

describe('uploadName', () => {
  it('keeps a plain name and strips folders and awkward characters', async () => {
    const { uploadName } = await import('../../src/server/app.js');
    expect(uploadName('report.pdf')).toBe('report.pdf');
    expect(uploadName('../../etc/passwd')).toBe('passwd');
    expect(uploadName('C:\\Users\\me\\a b.txt')).toBe('a b.txt');
    expect(uploadName('.env')).toBe('env');
    expect(uploadName('$(rm -rf).txt')).toBe('_(rm -rf).txt');
    expect(uploadName('')).toBe('file');
    expect(uploadName('..')).toBe('file');
  });
});

describe('gitBranch', () => {
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();

  it('follows the checked-out branch, a detached commit and a linked worktree, from any subfolder', () => {
    const root = mkdtempSync(join(tmpdir(), 'mdgit-'));
    try {
      const repo = join(root, 'repo');
      mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one');
      expect(gitBranch(repo)).toBe('main');
      expect(gitBranch(join(repo, 'src', 'deep'))).toBe('main');

      git(repo, 'switch', '-q', '-c', 'feature/login');
      expect(gitBranch(join(repo, 'src'))).toBe('feature/login');

      const sha = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'switch', '-q', '--detach');
      expect(gitBranch(repo)).toBe(sha.slice(0, 7));

      git(repo, 'switch', '-q', 'main');
      git(repo, 'worktree', 'add', '-q', '-b', 'wt-branch', join(root, 'wt'));
      expect(gitBranch(join(root, 'wt'))).toBe('wt-branch');
      expect(gitBranch(repo)).toBe('main');

      mkdirSync(join(root, 'plain'));
      expect(gitBranch(join(root, 'plain'))).toBeUndefined();
      expect(gitBranch(join(root, 'missing'))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
