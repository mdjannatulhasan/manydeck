import { describe, expect, it } from 'vitest';
import { pickToolProcesses, type ProcRow } from '../../src/server/procscan.js';

const TOOLS = ['codex', 'gemini', 'aider', 'opencode', 'cursor-agent'];

describe('pickToolProcesses', () => {
  it('picks interactive agent processes once, skipping daemons, one-shot commands and other programs', () => {
    const rows: ProcRow[] = [
      { pid: 10, ppid: 1, tty: 'ttys000', args: '-zsh' },
      // codex as really seen on macOS: node wrapper -> vendor binary -> background daemons without a terminal
      { pid: 20, ppid: 10, tty: 'ttys000', args: 'node /Users/u/.nvm/versions/node/v24/bin/codex' },
      { pid: 21, ppid: 20, tty: 'ttys000', args: '/Users/u/lib/node_modules/@openai/codex/vendor/aarch64-apple-darwin/bin/codex' },
      { pid: 22, ppid: 21, tty: '??', args: '/Users/u/.codex/packages/app-server-daemon/bin/codex app-server --listen unix://' },
      { pid: 30, ppid: 10, tty: 'pts/3', args: 'node /usr/local/bin/gemini --yolo' },
      { pid: 40, ppid: 10, tty: 'ttys002', args: 'codex exec "do something"' },
      { pid: 50, ppid: 10, tty: 'ttys003', args: 'vim codex.md' },
      { pid: 60, ppid: 10, tty: '?', args: 'aider' },
    ];
    expect(pickToolProcesses(rows, TOOLS, 999)).toEqual([
      { pid: 20, tool: 'codex' },
      { pid: 30, tool: 'gemini' },
    ]);
  });

  it('skips sessions started by manydeck itself (descendants of the server process)', () => {
    const rows: ProcRow[] = [
      { pid: 100, ppid: 1, tty: 'ttys000', args: 'node /usr/local/bin/manydeck' },
      { pid: 101, ppid: 100, tty: 'ttys009', args: 'codex' },
      { pid: 200, ppid: 1, tty: 'ttys001', args: 'codex' },
    ];
    expect(pickToolProcesses(rows, TOOLS, 100)).toEqual([{ pid: 200, tool: 'codex' }]);
  });

  it('reads Windows command lines (quoted paths, .exe/.cmd/.js names, no terminal column)', () => {
    const rows: ProcRow[] = [
      { pid: 5, ppid: 1, args: '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js' },
      { pid: 6, ppid: 5, args: 'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\vendor\\codex.exe' },
      { pid: 7, ppid: 1, args: 'C:\\Users\\u\\AppData\\Roaming\\npm\\gemini.cmd mcp list' },
    ];
    expect(pickToolProcesses(rows, TOOLS, 999)).toEqual([{ pid: 5, tool: 'codex' }]);
  });
});
