// Shared contract between server, core modules and web UI.
// Planner-owned: do not change shapes without recording it in SPEC.md "Contract changes".

export type ToolKind = 'claude' | 'codex' | 'gemini' | 'aider' | 'opencode' | 'cursor-agent' | 'custom';

export type ProfileSource = 'path' | 'alias' | 'function' | 'script' | 'config-dir' | 'manual';

/** A launchable agent identity, e.g. "Claude Office" = claude + CLAUDE_CONFIG_DIR=~/.claude-office */
export interface Profile {
  id: string; // stable slug, e.g. "claude-office"
  name: string; // display name, user-editable
  tool: ToolKind;
  command: string; // executable (absolute path or name on PATH)
  args: string[];
  env: Record<string, string>; // extra env vars (e.g. CLAUDE_CONFIG_DIR)
  configDir?: string; // absolute path of the tool's config dir, if known
  aliasName?: string; // the shell alias/function/script name the user types, if any
  color: string; // hex, user-editable
  source: ProfileSource;
  hooksInstalled?: boolean;
  hidden?: boolean;
}

export type SessionStatus =
  | 'starting'
  | 'working' // yellow
  | 'needs_input' // red, pulsing: question or permission prompt
  | 'idle' // green: finished / ready for next prompt
  | 'ended' // grey: process exited
  | 'error';

export interface Session {
  id: string; // short id, also exported to the process as MANYDECK_SESSION_ID
  profileId: string;
  title: string;
  cwd: string;
  branch?: string; // git branch checked out in cwd (short commit id when detached), followed while the session runs
  status: SessionStatus;
  statusReason?: string; // e.g. "Permission: Bash", "Asked a question", "Finished"
  backend: 'tmux' | 'pty' | 'none'; // 'none': external session, manydeck has no terminal for it
  // launched from UI, from the user's own terminal via `manydeck run`, or 'external': a Claude session started
  // outside manydeck and only known through its hooks (watch-only: status and chat, no terminal, no input)
  origin: 'dashboard' | 'terminal' | 'external';
  createdAt: number;
  lastActivityAt: number;
  lastStatusChangeAt: number;
  toolSessionId?: string; // e.g. Claude session id (from hooks), used for resume
  transcriptPath?: string; // e.g. Claude JSONL transcript, used for chat view
  exitCode?: number;
  unread?: boolean; // status changed to needs_input/idle while not focused
  // from the transcript, when the tool writes one (Claude Code, Codex)
  model?: string;
  effort?: string;
  contextTokens?: number;
  contextWindow?: number;
  contextWindowEstimated?: boolean; // the tool does not record its window size; this is a guess
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string; // markdown
  toolName?: string;
  timestamp?: number;
}

export interface Template {
  id: string;
  name: string;
  text: string;
}

export interface HistoryEntry {
  toolSessionId: string;
  cwd: string;
  summary: string; // first user prompt or summary line
  updatedAt: number;
  transcriptPath: string;
}

export interface Settings {
  sound: boolean;
  desktopNotifications: boolean;
  shellWrapInstalled: boolean;
  autoInstallHooks: boolean; // default true
  autoInstallShellWrap: boolean; // default true; turned off by an explicit uninstall so it is not re-added
}

export interface AppState {
  version: string;
  platform: NodeJS.Platform | string;
  tmuxAvailable: boolean;
  home: string;
  profiles: Profile[];
  sessions: Session[];
  templates: Template[];
  settings: Settings;
}

export interface FsListing {
  path: string;
  parent: string | null;
  home: string;
  entries: { name: string; isDir: boolean }[]; // directories first; hidden dirs included but flagged by leading dot
  recents: string[]; // recently used cwds
}

export interface SearchHit {
  sessionId: string;
  line: number;
  text: string; // matching line, ANSI stripped
}

/** Normalised hook event posted by ~/.manydeck/hook.cjs to POST /api/hook */
export interface HookEvent {
  sessionId?: string; // MANYDECK_SESSION_ID from env; absent for untracked sessions
  event: 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'Notification' | 'Stop' | 'SubagentStop' | 'SessionEnd' | string;
  payload: Record<string, unknown>; // raw hook JSON from the tool (session_id, transcript_path, cwd, message, tool_name ...)
}

// ---------- WebSocket protocol (/ws?token=...) ----------
export type ClientMsg =
  | { t: 'attach'; sessionId: string; cols: number; rows: number }
  | { t: 'detach'; sessionId: string }
  | { t: 'input'; sessionId: string; data: string } // raw keystrokes
  | { t: 'resize'; sessionId: string; cols: number; rows: number }
  | { t: 'focus'; sessionId: string | null }; // clears unread

export type ServerMsg =
  | { t: 'state'; state: AppState } // sent on connect
  | { t: 'session'; session: Session } // created or updated
  | { t: 'session-removed'; id: string }
  | { t: 'profiles'; profiles: Profile[] }
  | { t: 'templates'; templates: Template[] }
  | { t: 'settings'; settings: Settings }
  | { t: 'replay'; sessionId: string; data: string; cols?: number; rows?: number } // screen/scrollback snapshot after attach, and the session's size
  | { t: 'size'; sessionId: string; cols: number; rows: number } // the session's terminal size changed
  | { t: 'output'; sessionId: string; data: string }
  | { t: 'chat'; sessionId: string; messages: ChatMessage[]; reset?: boolean };

export interface CreateSessionRequest {
  profileId: string;
  cwd: string;
  title?: string;
  count?: number; // default 1
  initialPrompt?: string;
  resumeToolSessionId?: string;
}

export interface SendInputRequest {
  text: string;
  submit?: boolean; // press Enter after pasting; default true
}

export interface BroadcastRequest extends SendInputRequest {
  sessionIds: string[];
}
