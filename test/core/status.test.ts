import { describe, expect, it } from 'vitest';
import { createStatusDetector, stripAnsi } from '../../src/core/index.js';
import type { SessionStatus } from '../../src/shared/types.js';

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const MENU = '\x1b[2K\nBash command\n  rm -rf build\n\nDo you want to proceed?\n\x1b[36m❯ 1. Yes\x1b[0m\n  2. No\n';

/** feed a spinner at 10Hz from t0 for ms milliseconds; returns the last timestamp */
function spin(d: ReturnType<typeof createStatusDetector>, t0: number, ms: number): number {
  let t = t0;
  for (let i = 0; t < t0 + ms; i++, t += 100) d.feed(`\r\x1b[2K${SPIN[i % 10]} Working... (esc to interrupt)`, t);
  return t - 100;
}

function track(d: ReturnType<typeof createStatusDetector>) {
  const log: Array<[SessionStatus, string | undefined]> = [];
  d.onChange((s, r) => log.push([s, r]));
  return log;
}

describe('stripAnsi', () => {
  it('removes CSI, OSC, charset and control sequences', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m \x1b[1;32mgreen\x1b[m')).toBe('red green');
    expect(stripAnsi('\x1b]0;window title\x07text')).toBe('text');
    expect(stripAnsi('\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\')).toBe('link');
    expect(stripAnsi('\x1b(Bplain\x1b=\x1b>')).toBe('plain');
    expect(stripAnsi('a\x1b[2K\x1b[1A\x1b[?25lb\x1b[?25h')).toBe('ab');
    expect(stripAnsi('x\u009b31my')).toBe('xy');
    expect(stripAnsi('bell\x07here\x00')).toBe('bellhere');
    expect(stripAnsi('line1\r\nline2\n')).toBe('line1\nline2\n');
    expect(stripAnsi('❯ 1. Yes ⠋')).toBe('❯ 1. Yes ⠋');
    expect(stripAnsi('')).toBe('');
  });
});

describe('heuristics (no hooks)', () => {
  it('starts as "starting" and becomes idle after quiet output', () => {
    const d = createStatusDetector('claude');
    const log = track(d);
    expect(d.status).toBe('starting');
    d.feed('Welcome to Claude Code\n> ', 0);
    d.tick(1000);
    expect(d.status).toBe('starting');
    d.tick(2900);
    expect(d.status).toBe('starting');
    d.tick(3100);
    expect(d.status).toBe('idle');
    expect(log).toEqual([['idle', 'Idle']]);
  });

  it('spinner output means working; quiet period debounces; idle after 3s of silence', () => {
    const d = createStatusDetector('claude');
    const log = track(d);
    d.feed('banner\n> ', 0);
    d.tick(3500);
    expect(d.status).toBe('idle');
    d.onUserInput(5000);
    // echo of the typed text within 300ms is ignored
    d.feed('fix the bug', 5100);
    expect(d.status).toBe('idle');
    // agent response after the submit
    const end = spin(d, 6000, 3000);
    expect(d.status).toBe('working');
    d.tick(end + 500);
    expect(d.status).toBe('working');
    d.tick(end + 1600); // flow stopped but < idle threshold
    expect(d.status).toBe('working');
    d.tick(end + 3100);
    expect(d.status).toBe('idle');
    expect(log.map((l) => l[0])).toEqual(['idle', 'working', 'idle']);
  });

  it('does not flap on a lone redraw/cursor chunk while idle', () => {
    const d = createStatusDetector('codex');
    d.feed('ready\n', 0);
    d.tick(4000);
    expect(d.status).toBe('idle');
    const log = track(d);
    d.feed('\x1b[?25h', 5000); // control only
    d.feed('\x1b[2J\x1b[Hscreen repaint with some text', 6000); // one-off repaint (e.g. attach)
    d.tick(6500);
    d.tick(10000);
    expect(d.status).toBe('idle');
    expect(log).toEqual([]);
  });

  it('a slow 1Hz clock does not turn idle into working', () => {
    const d = createStatusDetector('claude');
    d.feed('x', 0);
    d.tick(4000);
    for (let t = 5000; t < 20000; t += 1000) {
      d.feed(`12:00:${t / 1000}`, t);
      d.tick(t + 500);
    }
    expect(d.status).toBe('idle');
  });

  it('ignores output within 300ms of user input (echo / resize redraw)', () => {
    const d = createStatusDetector('claude');
    d.feed('ready', 0);
    d.tick(4000);
    d.onUserInput(10000);
    for (let t = 10010; t < 10290; t += 20) d.feed('typing echo ' + t, t);
    d.tick(12000);
    expect(d.status).toBe('idle');
  });

  it('permission menu -> needs_input after 1.5s of quiet, with a reason', () => {
    const d = createStatusDetector('claude');
    d.feed('ready', 0);
    d.tick(4000);
    d.onUserInput(5000);
    const end = spin(d, 5500, 2000);
    expect(d.status).toBe('working');
    d.feed(MENU, end + 100);
    d.tick(end + 800);
    expect(d.status).toBe('working'); // still within flow window
    d.tick(end + 1700);
    expect(d.status).toBe('needs_input');
    expect(d.reason).toBe('Permission requested');
    // stays needs_input while the menu is displayed
    d.tick(end + 5000);
    d.tick(end + 60000);
    expect(d.status).toBe('needs_input');
  });

  it('answering the prompt goes needs_input -> working -> idle without flicker', () => {
    const d = createStatusDetector('claude');
    d.feed(MENU, 0);
    d.tick(2000);
    expect(d.status).toBe('needs_input');
    const log = track(d);
    d.onUserInput(5000);
    d.feed('\x1b[2K', 5050); // redraw/echo
    d.tick(5200);
    expect(d.status).toBe('needs_input'); // no output yet: do not flicker
    const end = spin(d, 5600, 2000);
    expect(d.status).toBe('working');
    d.tick(end + 3100);
    expect(d.status).toBe('idle');
    expect(log.map((l) => l[0])).toEqual(['working', 'idle']);
  });

  it('answering with a tiny follow-up output does not leave a stale needs_input', () => {
    const d = createStatusDetector('claude');
    d.feed(MENU, 0);
    d.tick(2000);
    expect(d.status).toBe('needs_input');
    d.onUserInput(5000);
    d.feed('Interrupted by user', 5600);
    d.tick(7000);
    d.tick(9000);
    expect(d.status).toBe('idle');
  });

  it('arrow-key navigation inside a menu keeps needs_input', () => {
    const d = createStatusDetector('claude');
    d.feed(MENU, 0);
    d.tick(2000);
    d.onUserInput(5000);
    d.feed(MENU.replace('❯ 1.', '  1.').replace('  2. No', '❯ 2. No'), 5050); // redraw echo within 300ms
    d.tick(6000);
    d.tick(9000);
    expect(d.status).toBe('needs_input');
  });

  const PROMPTS: Array<[string, string, string]> = [
    ['claude', 'Do you want to make this edit to src/a.ts?\n❯ 1. Yes\n  2. Yes, allow all edits\n  3. No, and tell Claude what to do differently (esc)', 'Permission requested'],
    ['claude', 'Which approach?\n❯ 1. A\n  2. B\nEnter to select · ↑/↓ to navigate · Esc to cancel', 'Asked a question'],
    ['claude', 'Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit', 'Trust folder?'],
    ['codex', 'Would you like to run the following command?\n  $ ls\n› 1. Yes, proceed (y)\n  2. Yes, and don\'t ask again\n  3. No, and tell Codex what to do differently (esc)', 'Permission requested'],
    ['gemini', 'Allow execution of: \'ls -la\'?\n● 1. Allow once\n  2. Allow for this session\n  3. No, suggest changes (esc)', 'Permission requested'],
    ['gemini', 'Waiting for user confirmation...', 'Waiting for confirmation'],
    ['aider', 'Add file to the chat? (Y)es/(N)o [Yes]:', 'Confirmation requested'],
    ['custom', 'Overwrite file? (y/n) ', 'Confirmation requested'],
    ['custom', 'Continue? [Y/n] ', 'Confirmation requested'],
    ['custom', 'Press Enter to continue', 'Waiting for a key press'],
    ['custom', 'Waiting for your approval', 'Waiting for your input'],
    ['custom', 'Allow this tool to access the network?', 'Permission requested'],
  ];
  for (const [tool, text, reason] of PROMPTS) {
    it(`detects ${tool} prompt: ${text.split('\n')[0]!.slice(0, 40)}`, () => {
      const d = createStatusDetector(tool as any);
      d.feed('\x1b[1m' + text + '\x1b[0m\n', 0);
      d.tick(1600);
      expect(d.status).toBe('needs_input');
      expect(d.reason).toBe(reason);
    });
  }

  it('does not treat ordinary output as a prompt', () => {
    const d = createStatusDetector('claude');
    d.feed('I updated the file and ran the tests. Everything passes.\n> ', 0);
    d.tick(5000);
    expect(d.status).toBe('idle');
  });

  it('prompt scrolled out of the tail by later output is ignored', () => {
    const d = createStatusDetector('claude');
    d.feed(MENU, 0);
    // later (no input event): many lines of new output
    d.feed(Array.from({ length: 30 }, (_, i) => `result line ${i}`).join('\n') + '\n> ', 100);
    d.tick(5000);
    expect(d.status).toBe('idle');
  });

  it('a prompt-looking line above a fresh "esc to interrupt" footer is not a prompt (agent is still busy)', () => {
    const d = createStatusDetector('codex');
    d.feed('Do you want to see the diff? I will continue.\nWorking (3s • esc to interrupt)\n', 0);
    d.tick(2000);
    expect(d.status).not.toBe('needs_input');
    const e = createStatusDetector('codex');
    e.feed('Working (3s • esc to interrupt)\nWould you like to run the following command?\n  1. Yes, proceed\n', 0);
    e.tick(2000);
    expect(e.status).toBe('needs_input');
  });

  it('markEnded is sticky', () => {
    const d = createStatusDetector('claude');
    d.feed('x', 0);
    d.markEnded('Exited with code 0');
    expect(d.status).toBe('ended');
    expect(d.reason).toBe('Exited with code 0');
    d.feed('more', 10);
    d.tick(10000);
    d.onUserInput(10001);
    expect(d.status).toBe('ended');
  });

  it('listener exceptions do not break the detector', () => {
    const d = createStatusDetector('claude');
    d.onChange(() => {
      throw new Error('boom');
    });
    const log = track(d);
    d.onHook({ event: 'Stop', payload: {} }, 0);
    expect(log).toEqual([['idle', 'Finished']]);
  });
});

describe('hooks', () => {
  it('maps events to statuses', () => {
    const d = createStatusDetector('claude');
    const log = track(d);
    d.onHook({ event: 'SessionStart', payload: { session_id: 's' } }, 0);
    expect(d.status).toBe('idle');
    d.onHook({ event: 'UserPromptSubmit', payload: {} }, 100);
    expect(d.status).toBe('working');
    d.onHook({ event: 'PreToolUse', payload: { tool_name: 'Bash' } }, 200);
    expect(d.status).toBe('working');
    expect(d.reason).toBe('Running Bash');
    d.onHook({ event: 'Notification', payload: { message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' } }, 300);
    expect(d.status).toBe('needs_input');
    expect(d.reason).toBe('Claude needs your permission to use Bash');
    d.onHook({ event: 'PostToolUse', payload: { tool_name: 'Bash' } }, 400);
    expect(d.status).toBe('working');
    d.onHook({ event: 'Stop', payload: {} }, 500);
    expect(d.status).toBe('idle');
    expect(d.reason).toBe('Finished');
    d.onHook({ event: 'SessionEnd', payload: { reason: 'other' } }, 600);
    expect(d.status).toBe('ended');
    expect(log.map((l) => l[0])).toEqual(['idle', 'working', 'working', 'needs_input', 'working', 'idle', 'ended']);
  });

  it('PermissionRequest raises needs_input immediately with the tool name', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'PreToolUse', payload: { tool_name: 'Edit' } }, 0);
    d.onHook({ event: 'PermissionRequest', payload: { tool_name: 'Edit' } }, 10);
    expect(d.status).toBe('needs_input');
    expect(d.reason).toBe('Permission: Edit');
    // Notification ~6s later keeps the message
    d.onHook({ event: 'Notification', payload: { message: 'Claude needs your permission to use Edit', notification_type: 'permission_prompt' } }, 6000);
    expect(d.status).toBe('needs_input');
  });

  it('idle "waiting for your input" notification stays idle, otherwise needs_input', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'Stop', payload: {} }, 0);
    d.onHook({ event: 'Notification', payload: { message: 'Claude is waiting for your input', notification_type: 'idle_prompt' } }, 60000);
    expect(d.status).toBe('idle');
    expect(d.reason).toBe('Finished');
    d.onHook({ event: 'Notification', payload: { message: 'Claude is waiting for your input' } }, 61000);
    expect(d.status).toBe('idle');
    const e = createStatusDetector('claude');
    e.onHook({ event: 'UserPromptSubmit', payload: {} }, 0);
    e.onHook({ event: 'Notification', payload: { message: 'Claude is waiting for your input', notification_type: 'idle_prompt' } }, 100);
    expect(e.status).toBe('needs_input');
  });

  it('non-attention notifications (auth_success, ...) do not change status', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'Stop', payload: {} }, 0);
    for (const t of ['auth_success', 'elicitation_complete', 'agent_completed', 'quota_auto_resume_fired']) {
      d.onHook({ event: 'Notification', payload: { message: 'x', notification_type: t } }, 10);
      expect(d.status).toBe('idle');
    }
    d.onHook({ event: 'Notification', payload: { notification_type: 'elicitation_dialog' } }, 20);
    expect(d.status).toBe('needs_input');
    expect(d.reason).toBe('Needs your attention');
  });

  it('SessionEnd with reason clear/resume is not the end of the process', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'UserPromptSubmit', payload: {} }, 0);
    d.onHook({ event: 'SessionEnd', payload: { reason: 'clear' } }, 10);
    expect(d.status).toBe('idle');
    d.onHook({ event: 'SessionStart', payload: {} }, 20);
    expect(d.status).toBe('idle');
  });

  it('SessionStart revives an ended session; other hooks do not', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'SessionEnd', payload: { reason: 'logout' } }, 0);
    expect(d.status).toBe('ended');
    d.onHook({ event: 'PreToolUse', payload: {} }, 10);
    expect(d.status).toBe('ended');
    d.onHook({ event: 'SessionStart', payload: {} }, 20);
    expect(d.status).toBe('idle');
  });

  it('once hooks are seen, redraw output does not flip idle to working', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'Stop', payload: {} }, 0);
    const log = track(d);
    spin(d, 1000, 3000);
    d.tick(8000);
    expect(d.status).toBe('idle');
    expect(log).toEqual([]);
  });

  it('final assistant question after Stop stays idle (hooks are authoritative)', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'UserPromptSubmit', payload: {} }, 0);
    d.feed('I made the change. Do you want to proceed with the refactor?\n', 500);
    d.onHook({ event: 'Stop', payload: {} }, 600);
    d.tick(5000);
    expect(d.status).toBe('idle');
  });

  it('heuristics still catch a prompt while hooks say working (before the Notification arrives)', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'PreToolUse', payload: { tool_name: 'Bash' } }, 0);
    d.feed(MENU, 100);
    d.tick(1000);
    expect(d.status).toBe('working');
    d.tick(1700);
    expect(d.status).toBe('needs_input');
  });

  it('answer in the terminal: needs_input -> (input + output) working even before PostToolUse', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'PermissionRequest', payload: { tool_name: 'Bash' } }, 0);
    expect(d.status).toBe('needs_input');
    d.onUserInput(5000);
    d.feed('Running...', 5600);
    expect(d.status).toBe('working');
  });

  it('a working session that goes silent without Stop (e.g. user pressed Esc) eventually becomes idle', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'UserPromptSubmit', payload: {} }, 0);
    d.feed('thinking', 500);
    d.tick(4000);
    expect(d.status).toBe('working');
    d.tick(7000);
    expect(d.status).toBe('working');
    d.tick(9000);
    expect(d.status).toBe('idle');
  });

  it('startup banner swallowed as echo (keystroke/terminal reply just before it) still leaves "starting" after quiet', () => {
    const d = createStatusDetector('codex');
    d.onUserInput(1000); // e.g. xterm answering a device-attributes query on attach
    d.feed('FakeAgent v1.0 ready.\n> ', 1100); // within echoMs: discarded as echo
    d.tick(2000);
    expect(d.status).toBe('starting');
    d.tick(4500);
    expect(d.status).toBe('idle');
  });

  it('long tool runs with periodic hook events stay working', () => {
    const d = createStatusDetector('claude');
    d.onHook({ event: 'PreToolUse', payload: { tool_name: 'Bash' } }, 0);
    for (let t = 5000; t < 60000; t += 5000) {
      d.onHook({ event: 'PreToolUse', payload: { tool_name: 'Bash' } }, t);
      d.tick(t + 4000);
    }
    expect(d.status).toBe('working');
  });
});
