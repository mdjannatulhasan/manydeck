import type { HookEvent, SessionStatus, ToolKind } from '../shared/types.js';

// ---------------------------------------------------------------------------
// ANSI stripping

const ANSI_RE = new RegExp(
  [
    '\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)', // OSC ... BEL | ST
    '\\u001b[PX^_][^\\u001b]*(?:\\u001b\\\\)', // DCS / SOS / PM / APC ... ST
    '[\\u001b\\u009b]\\[[0-?]*[ -/]*[@-~]', // CSI (7-bit)
    '\\u009b[0-?]*[ -/]*[@-~]', // CSI (8-bit)
    '\\u009d[^\\u0007\\u009c]*(?:\\u0007|\\u009c)', // OSC (8-bit)
    '\\u001b[ -/]+[0-~]', // nF escapes, e.g. ESC ( B
    '\\u001b[0-~]', // two-character escapes
  ].join('|'),
  'g',
);
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** Remove ANSI/VT escape sequences and stray control characters. CRLF becomes LF; a lone CR is kept. */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(CONTROL_RE, '');
}

// ---------------------------------------------------------------------------
// table-driven heuristics

export interface PromptRule {
  re: RegExp;
  reason: string;
}
export interface ToolRules {
  /** patterns that mean "the agent is waiting for the human"; first match wins (most specific first) */
  prompts: PromptRule[];
  /** patterns shown while the agent is busy (kept alive for a few seconds of silence) */
  working: RegExp[];
}

const GENERIC_PROMPTS: PromptRule[] = [
  { re: /\(y\/n\)|\[y\/n\]|\[y\/N\]|\[Y\/n\]|\(yes\/no\)|\[yes\/no\]|\(Y\)es\/\(N\)o|\(y\)es\/\(n\)o/i, reason: 'Confirmation requested' },
  { re: /❯\s*1\.\s*(Yes|Allow|Approve|Proceed|Accept)/, reason: 'Permission requested' },
  { re: /\bDo you want to\b[^\n]*\?/i, reason: 'Asked a question' },
  { re: /\bWould you like to\b[^\n]*\?/i, reason: 'Asked a question' },
  { re: /\bAllow\b[^\n]{0,120}\?/, reason: 'Permission requested' },
  { re: /\bapprove\b[^\n]{0,120}\?/i, reason: 'Approval requested' },
  { re: /Press (?:Enter|any key|return) to (?:continue|confirm|proceed)/i, reason: 'Waiting for a key press' },
  { re: /Waiting for (?:your|user)\b/i, reason: 'Waiting for your input' },
];

const GENERIC_WORKING: RegExp[] = [/esc to interrupt/i, /\(esc to cancel, \d+s\)/i, /ctrl\+c to (?:interrupt|stop)/i];

export const TOOL_RULES: Record<string, ToolRules> = {
  claude: {
    prompts: [
      { re: /Enter to select\s*[·•|-]\s*(?:↑\/↓|Tab\/Arrow keys)/i, reason: 'Asked a question' },
      { re: /Do you trust the files in this folder/i, reason: 'Trust folder?' },
      { re: /Do you want to (?:proceed|make this edit|create|overwrite|delete|run|allow|apply)[^\n]*\?/i, reason: 'Permission requested' },
      { re: /Would you like to proceed\?|Ready to code\?/i, reason: 'Plan approval requested' },
      { re: /tell Claude what to do differently/i, reason: 'Permission requested' },
      { re: /Esc to cancel\s*·\s*Tab to (?:add|amend)/i, reason: 'Permission requested' },
      { re: /❯\s*1\.\s+Yes/, reason: 'Permission requested' },
    ],
    working: [/esc to interrupt/i, /ctrl\+c to interrupt/i],
  },
  codex: {
    prompts: [
      { re: /Would you like to (?:run|make|apply|allow)[^\n]*\?/i, reason: 'Permission requested' },
      { re: /Allow Codex to[^\n]*\?|Allow command\?/i, reason: 'Permission requested' },
      { re: /Yes, proceed|Yes, and don't ask again/i, reason: 'Permission requested' },
      { re: /tell Codex what to do differently/i, reason: 'Permission requested' },
      { re: /Press enter to confirm or esc to cancel/i, reason: 'Confirmation requested' },
      { re: /Do you trust the contents of this directory/i, reason: 'Trust directory?' },
    ],
    working: [/esc to interrupt/i, /Working \(\d+s/i],
  },
  gemini: {
    prompts: [
      { re: /Allow execution of[^\n]*\?/i, reason: 'Permission requested' },
      { re: /Allow once|Allow for this session|Yes, allow always/i, reason: 'Permission requested' },
      { re: /Apply this change\?/i, reason: 'Permission requested' },
      { re: /Waiting for user confirmation/i, reason: 'Waiting for confirmation' },
      { re: /Do you trust this folder\?/i, reason: 'Trust folder?' },
    ],
    working: [/\(esc to cancel, \d+s\)/i],
  },
  aider: {
    prompts: [
      { re: /\(Y\)es\/\(N\)o|\[Yes\]:|\(Y\)es\/\(N\)o\/\(A\)ll|Run shell command\?|Add file to the chat\?/i, reason: 'Confirmation requested' },
    ],
    working: [/Tokens:.*sent/i],
  },
  opencode: { prompts: [{ re: /Permission required|Allow once|Allow always/i, reason: 'Permission requested' }], working: [/esc interrupt/i] },
  'cursor-agent': {
    prompts: [{ re: /Run \(once\)|Add to allowlist|Reject \(esc\)/i, reason: 'Permission requested' }],
    working: [/ctrl\+c to stop/i],
  },
};

function rulesFor(tool: ToolKind): { prompts: PromptRule[]; working: RegExp[] } {
  const t = TOOL_RULES[tool];
  return { prompts: [...(t?.prompts ?? []), ...GENERIC_PROMPTS], working: [...(t?.working ?? []), ...GENERIC_WORKING] };
}

// ---------------------------------------------------------------------------
// detector

export interface StatusDetector {
  feed(chunk: string, now?: number): void;
  onHook(ev: HookEvent, now?: number): void;
  onUserInput(now?: number): void;
  tick(now?: number): void;
  /** additive: the process behind the session exited */
  markEnded(reason?: string, now?: number): void;
  readonly status: SessionStatus;
  readonly reason?: string;
  onChange(cb: (status: SessionStatus, reason?: string) => void): void;
}

export const TIMING = {
  /** output within this window of a keystroke is echo/redraw and does not count as activity */
  echoMs: 300,
  /** output newer than this means the agent is still producing output */
  flowMs: 1500,
  /** quiet for this long without a prompt means idle */
  idleMs: 3000,
  /** with hooks: how long a "working" state may be silent (no output, no hook) before we give up */
  hookStaleMs: 8000,
  /** output arriving this soon after user input is treated as the agent's response */
  responseMs: 5000,
  /** sustained output: this many chunks within rateWindowMs and flow lasting minFlowMs */
  rateChunks: 3,
  rateWindowMs: 1000,
  minFlowMs: 600,
  startingFlowMs: 2500,
} as const;

const NON_ATTENTION_NOTIFICATIONS = new Set([
  'auth_success',
  'auth_storage_failure',
  'elicitation_complete',
  'elicitation_response',
  'agent_completed',
  'quota_auto_resume_fired',
  'quota_auto_resume_stale',
  'quota_auto_resume_disabled',
  'plugin_notification',
]);

const MAX_BUF = 8000;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

export function createStatusDetector(tool: ToolKind): StatusDetector {
  const rules = rulesFor(tool);
  const listeners: Array<(status: SessionStatus, reason?: string) => void> = [];

  let status: SessionStatus = 'starting';
  let reason: string | undefined;
  let hooksSeen = false;
  let buf = '';
  let lastActivityAt: number | undefined; // last non-echo visible output
  let lastHookAt: number | undefined;
  let lastInputAt: number | undefined;
  let lastSeenAt: number | undefined; // last visible output of any kind, even if it was discarded as echo
  let flowStart = 0;
  let activity: number[] = [];
  let answeredPending = false;

  const commit = (next: SessionStatus, why: string | undefined) => {
    if (next === status && why === reason) return;
    const statusChanged = next !== status;
    status = next;
    reason = why;
    if (statusChanged && next !== 'needs_input') answeredPending = false;
    for (const cb of listeners.slice()) {
      try {
        cb(status, reason);
      } catch {
        /* listener errors must not break detection */
      }
    }
  };

  const screenTail = (): string => {
    const t = buf.slice(-1500);
    const lines = t.split('\n').filter((l) => l.trim() !== '');
    return lines.slice(-12).join('\n');
  };

  /** Prompt rule matching the tail of the screen, unless a "busy" hint (esc to interrupt) was drawn after it. */
  const matchPrompt = (): string | undefined => {
    const tail = screenTail();
    if (!tail) return undefined;
    for (const r of rules.prompts) {
      const m = r.re.exec(tail);
      if (!m) continue;
      let hintAt = -1;
      for (const w of rules.working) {
        const g = new RegExp(w.source, w.flags.includes('g') ? w.flags : w.flags + 'g');
        for (let h = g.exec(tail); h; h = g.exec(tail)) hintAt = Math.max(hintAt, h.index);
      }
      if (hintAt > m.index) return undefined;
      return r.reason;
    }
    return undefined;
  };

  /** Time of the latest sign of life: output, hook or keystroke. */
  const lastLife = (): number | undefined => {
    if (lastActivityAt === undefined && lastHookAt === undefined) return undefined;
    return Math.max(lastActivityAt ?? 0, lastHookAt ?? 0, lastInputAt ?? 0);
  };

  const det: StatusDetector = {
    get status() {
      return status;
    },
    get reason() {
      return reason;
    },

    onChange(cb) {
      listeners.push(cb);
    },

    feed(chunk, now = Date.now()) {
      const text = stripAnsi(chunk).replace(/\r(?!\n)/g, '\n');
      if (!text) return;
      buf = (buf + text).slice(-MAX_BUF);
      if (!/\S/.test(text)) return;
      lastSeenAt = now;
      if (lastInputAt !== undefined && now >= lastInputAt && now - lastInputAt < TIMING.echoMs) return; // echo / redraw
      if (lastActivityAt === undefined || now - lastActivityAt >= TIMING.flowMs) {
        flowStart = now;
        activity = [];
      }
      activity.push(now);
      if (activity.length > 30) activity = activity.slice(-30);
      lastActivityAt = now;
      if (status === 'ended') return;

      if (hooksSeen) {
        if (status === 'needs_input' && answeredPending) commit('working', 'Working');
        return;
      }
      const inResponse = lastInputAt !== undefined && now >= lastInputAt && now - lastInputAt <= TIMING.responseMs;
      const burst = activity.filter((t) => now - t <= TIMING.rateWindowMs).length >= TIMING.rateChunks;
      const sustained = burst && now - flowStart >= TIMING.minFlowMs;
      if (status === 'working') return;
      if (status === 'starting') {
        if (inResponse || (burst && now - flowStart >= TIMING.startingFlowMs)) commit('working', 'Working');
        return;
      }
      if (status === 'needs_input' && !answeredPending && !sustained) return;
      if (inResponse || sustained) commit('working', 'Working');
    },

    onHook(ev, now = Date.now()) {
      hooksSeen = true;
      const name = ev.event;
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      if (status === 'ended' && name !== 'SessionStart') return;
      switch (name) {
        case 'SessionStart':
          lastHookAt = now;
          if (status === 'starting' || status === 'ended') commit('idle', 'Session started');
          return;
        case 'UserPromptSubmit':
          lastHookAt = now;
          commit('working', 'Working');
          return;
        case 'PreToolUse': {
          lastHookAt = now;
          if (status === 'needs_input' && !answeredPending) {
            // PermissionRequest fires after PreToolUse; a PreToolUse while still waiting is out-of-order, keep the prompt
            return;
          }
          const tn = str(p.tool_name);
          commit('working', tn ? `Running ${tn}` : 'Working');
          return;
        }
        case 'PostToolUse':
        case 'PostToolUseFailure':
          lastHookAt = now;
          commit('working', 'Working');
          return;
        case 'PermissionRequest': {
          lastHookAt = now;
          const tn = str(p.tool_name);
          commit('needs_input', tn ? `Permission: ${tn}` : 'Permission requested');
          return;
        }
        case 'Notification': {
          lastHookAt = now;
          const type = str(p.notification_type);
          const msg = str(p.message);
          if (type && NON_ATTENTION_NOTIFICATIONS.has(type)) return;
          const waitingIdle = type === 'idle_prompt' || (msg !== undefined && /waiting for your input/i.test(msg));
          if (waitingIdle && status === 'idle') return;
          commit('needs_input', msg ?? (waitingIdle ? 'Waiting for your input' : 'Needs your attention'));
          return;
        }
        case 'Stop':
          lastHookAt = now;
          commit('idle', 'Finished');
          return;
        case 'SessionEnd': {
          lastHookAt = now;
          const r = str(p.reason);
          if (r === 'clear' || r === 'resume') commit('idle', r === 'clear' ? 'Session cleared' : 'Session switched');
          else commit('ended', 'Session ended');
          return;
        }
        default:
          return;
      }
    },

    onUserInput(now = Date.now()) {
      lastInputAt = now;
      // whatever was on screen before the keystroke is stale (answered menu, submitted prompt)
      buf = '';
      if (status === 'needs_input') answeredPending = true;
    },

    markEnded(why, now = Date.now()) {
      void now;
      commit('ended', why ?? 'Process exited');
    },

    tick(now = Date.now()) {
      if (status === 'ended') return;
      // Output that arrived right after a keystroke is discarded as echo, so a session whose only output so far
      // was swallowed that way still needs a baseline to ever leave "starting".
      const life = lastLife() ?? lastSeenAt;
      if (life === undefined) return;
      const quiet = now - life;
      if (quiet < TIMING.flowMs) return;

      const prompt = matchPrompt();
      if (hooksSeen) {
        if (status === 'working') {
          if (prompt) commit('needs_input', prompt);
          else if (quiet >= TIMING.hookStaleMs) commit('idle', 'Idle');
        } else if (status === 'needs_input') {
          if (answeredPending && !prompt && quiet >= TIMING.idleMs) commit('idle', 'Idle');
        } else if (status === 'starting' && quiet >= TIMING.idleMs) {
          commit(prompt ? 'needs_input' : 'idle', prompt ?? 'Idle');
        }
        return;
      }

      if (prompt) {
        commit('needs_input', prompt);
        return;
      }
      if (quiet >= TIMING.idleMs) {
        if (status === 'working') commit('idle', 'Finished');
        else if (status === 'starting') commit('idle', 'Idle');
        else if (status === 'needs_input') commit('idle', 'Idle');
      }
    },
  };
  return det;
}
