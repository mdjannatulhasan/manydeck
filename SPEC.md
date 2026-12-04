# manydeck — spec

One local web dashboard to see and drive every AI coding-agent CLI session (Claude Code with multiple
accounts, Codex, Gemini, others). `npx manydeck` starts a localhost server and opens the browser.

## Decisions (from the user)
- Node/TypeScript, distributed via npm (`npx manydeck`). macOS, Linux, native Windows.
- Sessions are real terminals shown with xterm.js, plus a clean chat view where structured data exists.
- macOS/Linux: sessions live in tmux (dedicated socket `tmux -L manydeck`) so they survive server restarts
  and so sessions started in the user's own terminal appear in the dashboard with full control.
  Windows or no tmux: sessions are node-pty children of the server (die with it; Claude sessions can be resumed).
- Attention detection: Claude Code hooks (auto-installed, with backup) + terminal-output heuristics for all tools.
- Status colours: red pulsing = needs_input, yellow = working, green = idle/done, grey = ended.
  Browser notifications + sound + tab title badge `(2) manydeck`.
- Cross-send: broadcast box with target picker, and "forward selection to…" from any session's output.
- Access: bind 127.0.0.1 only, random free port, random token in URL (then cookie).
- Profiles: auto-scan + editable (rename, colour, env, hide). Shell aliases auto-wrapped so typing the
  alias in any terminal runs it tracked inside tmux.
- Layout: left sidebar (sessions grouped by profile, status dots), main focused session, top attention strip.
- v1 features: folder picker to launch N sessions, persistence/resume, searchable logs, saved prompt templates.

## Layout and ownership
```
src/shared/types.ts     contract (planner-owned)
src/server/**           Agent A: CLI, HTTP+WS server, session manager, backends, persistence, REST
src/core/**             Agent B: pure modules (no HTTP): discovery, hooks, shell wrap, status detector, chat/history parsers
web/**                  Agent C: Vite + React + TS + xterm.js; `npm --prefix web run build` outputs to dist/web
test/server, test/core  vitest tests by owner; test/fixtures/fake-agent.mjs (Agent B) simulates an agent CLI
```
Root package.json is owned by Agent A. Agent B uses only Node built-ins. Agent C has its own web/package.json.
ESM + NodeNext: relative imports need `.js` extensions.

## Runtime files — `~/.manydeck` (override with env `MANYDECK_HOME`)
- `config.json` — profile overrides/manual profiles, templates, settings, recent cwds
- `server.json` — `{port, token, hookSecret, pid}` of the running server (mode 0600)
- `state.json` — session metadata (for re-adopting tmux sessions and showing ended ones)
- `hook.cjs` — standalone dependency-free hook script (copied on start, so hooks don't depend on npx cache)
- `shell-init.sh`, `shell-init.ps1` — alias wrappers, sourced from the user's rc files
- `logs/<sessionId>.log` — ANSI-stripped output log per session (search + history)

**Tests and dev runs must never touch the real `~/.claude*`, rc files or `~/.manydeck`.** Every function
that touches the home dir takes a `home` option; tests use temp dirs and `MANYDECK_HOME`.

## Core module API (Agent B exports, Agent A consumes) — `src/core/index.ts` re-exports all
```ts
discoverProfiles(opts?: { home?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): Promise<Profile[]>
  // 1) known tools on PATH: claude, codex, gemini, aider, opencode, cursor-agent (Windows: .cmd/.exe/.ps1 via PATHEXT)
  // 2) shell aliases + functions in ~/.zshrc ~/.bashrc ~/.bash_aliases ~/.zshenv ~/.profile ~/.bash_profile
  //    ~/.config/fish/config.fish + functions/*.fish, PowerShell $PROFILE files — that invoke a known tool,
  //    capturing inline env (CLAUDE_CONFIG_DIR=..., CODEX_HOME=...) and extra args; follow one level of `source`
  // 3) wrapper scripts on PATH (small text files that exec a known tool with env)
  // 4) config dirs: ~/.claude, ~/.claude-*, ~/.config/claude*, ~/.codex*, ~/.gemini* that look real
  //    (contain settings.json / .credentials.json / projects/) and aren't already covered → profile with env set
  // Dedupe by (tool, resolved configDir, args). Name: "claude-office" → "Claude Office". Stable id slug. Stable colour from palette.
mergeProfiles(discovered: Profile[], saved: Profile[]): Profile[]   // saved (user edits/manual) win; keep hidden flags

ensureHookScript(mdHome: string): Promise<string>                    // writes hook.cjs, returns path
installClaudeHooks(configDir: string, hookScriptPath: string): Promise<{ changed: boolean; backupPath?: string }>
uninstallClaudeHooks(configDir: string): Promise<{ changed: boolean }>
claudeHooksInstalled(configDir: string): Promise<boolean>
  // edits <configDir>/settings.json: adds command hooks for SessionStart, UserPromptSubmit, PreToolUse,
  // PostToolUse, Notification, Stop, SessionEnd → `node "<hook.cjs>" <Event>`. Idempotent, preserves all other
  // settings/hooks, backup `settings.json.manydeck-backup-<ts>` before first change, tolerant of missing/invalid file
  // (invalid JSON → do not write, throw descriptive error).
// hook.cjs: reads stdin JSON, reads server.json, POSTs {sessionId: env.MANYDECK_SESSION_ID, event, payload} to
//   http://127.0.0.1:<port>/api/hook with header x-manydeck-hook: <hookSecret>. 1s timeout, always exit 0, no output.

installShellWrap(profiles: Profile[], opts: { home?: string; mdHome: string; platform?: NodeJS.Platform }): Promise<{ files: string[] }>
uninstallShellWrap(opts): Promise<{ files: string[] }>
  // writes shell-init.sh (bash/zsh functions; fish file too) + shell-init.ps1; adds one marked source line
  // (`# >>> manydeck >>>` … `# <<< manydeck <<<`) to existing rc files, appended at the END so it overrides aliases.
  // Each wrapper: if `manydeck` is on PATH, stdout is a TTY and MANYDECK_SESSION_ID is unset →
  //   `manydeck run <profileId> -- "$@"`, else run the original command unchanged. Must `unalias` first.

createStatusDetector(tool: ToolKind): StatusDetector
interface StatusDetector {
  feed(chunk: string, now?: number): void      // raw PTY output
  onHook(ev: HookEvent, now?: number): void
  onUserInput(now?: number): void              // user typed / message sent
  tick(now?: number): void                     // call ~1/s
  readonly status: SessionStatus; readonly reason?: string
  onChange(cb: (status: SessionStatus, reason?: string) => void): void
}
  // Hooks are authoritative once seen for a session: UserPromptSubmit/PreToolUse/PostToolUse → working;
  // Notification → needs_input (reason from payload.message; "waiting for your input" idle notifications → idle
  // if last state was idle); Stop → idle ("Finished"); SessionEnd → ended.
  // Heuristics (no hooks, or between hooks): output flowing in last ~1.5s → working; quiet + tail of screen matches
  // prompt patterns (permission menus "❯ 1. Yes", "Do you want to", "(y/n)", "[Y/n]", "Allow", "Press Enter",
  // "approve", "Waiting for your") → needs_input; quiet ≥ 3s otherwise → idle. Ignore output caused by resize/redraw
  // within 300ms of onUserInput. Strip ANSI before matching (export stripAnsi()).

readClaudeTranscript(path: string, afterLine?: number): Promise<{ messages: ChatMessage[]; nextLine: number }>
listClaudeHistory(configDir: string, limit?: number): Promise<HistoryEntry[]>   // from <configDir>/projects/*/*.jsonl
resumeArgs(tool: ToolKind, toolSessionId: string): string[]                      // claude → ['--resume', id]
stripAnsi(s: string): string
```

## Server (Agent A)
CLI `manydeck`:
- `manydeck` / `manydeck start [--port n] [--no-open]` — start server (or, if one is alive per server.json, just open it).
  On start: ensureHookScript, discover+merge profiles, auto-install hooks on Claude profiles (settings.autoInstallHooks),
  re-adopt tmux sessions, print URL `http://127.0.0.1:<port>/?token=…`.
- `manydeck run <profileId> [-- args…]` — from a user terminal: create a tracked tmux session in $PWD running the
  profile, tell the server (POST /api/register; fine if server is down — it is adopted later), then attach this
  terminal to it. No tmux → run the command directly with MANYDECK_SESSION_ID set (status via hooks only).
- `manydeck profiles`, `manydeck shell install|uninstall`, `manydeck hooks install|uninstall`, `manydeck stop`.

Session backends implement one interface (`sessions/backend.ts`): create, list (adopt), attach stream
(onData), write, paste(text, submit), resize, snapshot (for replay), kill.
- tmux: socket `-L manydeck`, session name `md-<id>`, metadata in tmux user options (`@md_profile`, `@md_cwd`,
  `@md_title`, `@md_origin`) so sessions are adoptable without state.json. Stream by spawning
  `tmux -L manydeck attach -t md-<id>` in node-pty (one per session, lazily, kept while tracked for status detection).
  `set -g window-size latest`, `status off`, generous `history-limit`, `escape-time 0`, mouse off.
  paste = `load-buffer -` + `paste-buffer -p -d` then (if submit) `send-keys Enter` after ~80ms.
  Poll `list-sessions` every 2s to adopt/remove externally created/killed sessions.
- pty: node-pty spawn of the command directly (shell: on Windows resolve .cmd via `cmd.exe /c`). Ring buffer 200KB for replay.
  paste = bracketed paste sequence + `\r`.
Every session process gets env `MANYDECK_SESSION_ID`, the profile env, and `cwd`.
SessionManager owns: registry, one StatusDetector per session (feed output, tick), `unread` flag, log writer
(stripAnsi, line-buffered), state.json persistence (debounced), chat tailing (when transcriptPath known: poll
readClaudeTranscript every 1s while any client is attached, push `chat` messages), and broadcast to WS clients.
Hook `SessionStart` payload gives `session_id` + `transcript_path` → store on the session.

REST (JSON, all under `/api`, token required via cookie `md_token` / `Authorization: Bearer` / `?token=`;
`GET /?token=` sets the cookie (HttpOnly, SameSite=Strict) and redirects to `/`):
```
GET    /api/state                               → AppState
POST   /api/profiles/rescan                     → Profile[]
POST   /api/profiles            (manual)        PATCH /api/profiles/:id      DELETE /api/profiles/:id
POST   /api/profiles/:id/hooks                  DELETE /api/profiles/:id/hooks
GET    /api/profiles/:id/history                → HistoryEntry[]
POST   /api/sessions            CreateSessionRequest → Session[]
PATCH  /api/sessions/:id        {title}         DELETE /api/sessions/:id  (kill; ?forget=1 also removes ended record)
POST   /api/sessions/:id/input  SendInputRequest
POST   /api/broadcast           BroadcastRequest → {sent: string[], failed: string[]}
GET    /api/sessions/:id/chat?after=n           → {messages, nextLine}
GET    /api/sessions/:id/log?tail=500           → {lines: string[]}
GET    /api/search?q=…                          → SearchHit[] (max 200)
GET    /api/fs?path=…                           → FsListing        POST /api/fs/mkdir {path}
GET/POST /api/templates   PATCH/DELETE /api/templates/:id
PATCH  /api/settings                            POST/DELETE /api/shell-wrap
POST   /api/hook      HookEvent  (auth: header x-manydeck-hook = hookSecret, not the token)
POST   /api/register  {sessionId} (same hook-secret auth) → adopt now
```
WS: `/ws` (same token auth), messages per `ClientMsg` / `ServerMsg` in types.ts. Multiple clients may attach to one session.
Security: listen on 127.0.0.1 only; reject requests whose `Host` isn't `127.0.0.1:<port>`/`localhost:<port>`
(DNS rebinding) and WS/POST whose `Origin` is present and not the same; constant-time token compare.
Static: serve `dist/web` (resolve relative to the compiled file), SPA fallback.

## Web UI (Agent C)
Vite + React + TS, `@xterm/xterm` + fit/web-links/search addons. Dev proxy to the API; prod is static.
- Sidebar: sessions grouped by profile (profile colour chip, name), status dot (red pulsing / yellow / green / grey),
  title, cwd basename, time in state; ended sessions collapsed at the bottom. "+ New session" button. Rename inline, kill.
- Attention strip (top): chips for every `needs_input` session (reason + profile colour), click to focus; then recently
  finished unread ones. Keyboard: Ctrl/Cmd+K quick switcher, Alt+↑/↓ next/prev, Alt+A jump to next needing attention.
- Main: header (title, profile, cwd, status), tabs Terminal | Chat (Chat only when transcriptPath exists) | Log.
  Terminal = xterm attached over WS (attach/replay/output/input/resize). Keep one xterm instance per opened session.
  Chat = markdown bubbles from `chat` messages with an input that POSTs /input. Selecting text in terminal or chat shows
  "Forward to…" popover → pick session(s) → optional edit → send.
  The focused profile's colour tints the header and the input border so you always see WHICH account you're typing to.
- Broadcast bar (bottom, toggle): textarea, target chips (multi-select sessions, "all idle", by profile), templates
  dropdown, Send (Ctrl+Enter). Confirm when sending to >1 session.
- New-session dialog: profile cards, folder picker (browse via /api/fs, type path, recents, mkdir), count, title,
  optional initial prompt; tab "Resume" listing /history for Claude profiles.
- Settings: profiles table (rename, colour, env, hide, hooks on/off, rescan), templates CRUD, sound/notification
  toggles, shell-wrap install/uninstall.
- Search (Ctrl+Shift+F): /api/search across logs → jump to session + Log tab.
- Notifications: on transition into needs_input (and working→idle) for a non-focused session or hidden tab: Notification
  API (ask permission once), short WebAudio beep (no asset), document.title `(n) manydeck`, favicon dot.
- WS reconnect with backoff; on reconnect re-attach. Dark theme default, clean and dense; works at 1280px and narrow.

## Contract changes
(append here if a shape in types.ts must change; keep changes additive)

### Agent B (core) additions — all additive, signatures in "Core module API" unchanged
- `StatusDetector.markEnded(reason?, now?)`: extra method; call when the process exits (sets `ended`, sticky except a later `SessionStart` hook).
- Extra exports from `src/core/index.ts`: `shellWrapInstalled({home?})` (true if our marked block is in any known rc file, for `Settings.shellWrapInstalled`),
  `hookCommand(path, event)`, `HOOK_EVENTS`, `HOOK_SCRIPT_CONTENT`.
- Hooks: besides the 7 events listed, `PermissionRequest` is installed too (Claude fires it the moment the prompt appears; `Notification/permission_prompt`
  only after ~6 s). `claudeHooksInstalled` only requires the 7 core events. The detector maps `PermissionRequest` → needs_input "Permission: <tool>".
  Our hook entries are recognised by `node "<…/hook.cjs>" <Event>` where the script path contains "manydeck" or the file carries the `MANYDECK_HOOK_SCRIPT` marker.
  On Windows paths in the hook command use forward slashes (`node "C:/Users/x/.manydeck/hook.cjs" Stop`) so it works in Git Bash, cmd and PowerShell.
- Hook detector semantics: Notification types `auth_success`, `elicitation_complete|response`, `agent_completed`, `quota_*`, `plugin_notification` do not change status;
  `idle_prompt` / "waiting for your input" keeps `idle`, otherwise → needs_input. `SessionEnd` with reason `clear|resume` → idle (process still alive), other reasons → ended.
  With hooks seen, output heuristics can only raise needs_input from `working`, and a `working` session silent for 8 s (no output, no hook) falls back to idle (Esc-interrupt sends no Stop).
- Detector heuristics: `onUserInput` also discards the buffered screen text (an answered menu must not re-trigger). Working is only inferred from sustained output
  (≥3 chunks/1 s lasting ≥0.6 s) or output within 5 s after `onUserInput`; a single repaint or a 1 Hz clock does not flip idle→working.
- Discovery dedupe: key is (tool, resolved configDir, args, aliasName); same aliasName → first wins (alias/function > wrapper script > PATH tool > bare config dir).
  A bare config dir is only emitted when no other profile of that tool already uses it (args ignored). PATH tools get `aliasName = <tool>` so shell wrap can wrap plain `claude`.
  Extra gemini config dirs (`~/.gemini-x`) are not emitted (no env var to relocate them). Inline env values are stored as written (expanded), including any API keys the user put in an alias.
- Shell wrap: the TTY test requires BOTH stdin and stdout to be TTYs (so `echo x | claude` runs untouched). Non-interactive invocations bypass the wrapper
  (claude: `-p/--print/-h/-v` and `mcp config update doctor install …`; codex: `exec review login mcp …`; gemini: `-p mcp …`). The fallback is `env K=V <profile.command> <args> "$@"`
  (never the alias/function name, so no recursion). rc targets: `.bashrc` (+`.bash_profile` on darwin or if no `.bashrc`), `.zshrc`, fish `config.fish`, existing PowerShell profiles.
  Symlinked rc files are written through the link. Uninstall also deletes `shell-init.{sh,fish,ps1}` from mdHome.
- `stripAnsi` converts CRLF to LF but keeps a lone `\r` (spinner/progress overwrite) — the log writer may want to treat `\r` as "restart line".
- `readClaudeTranscript` line numbers are 0-based line indexes in the JSONL (blank/malformed lines count); results are cached by byte offset so 1 s polling is cheap.
  `ChatMessage.id` = entry uuid (`<uuid>:<n>` for the n-th message of one entry). `resumeArgs`: claude `--resume id`, codex `resume id`, cursor-agent `--resume id`, opencode `--session id`; others `[]`.

### Added by Agent A (server) - all additive, no shapes in types.ts changed
- Env vars: `MANYDECK_HOME` (runtime dir), `MANYDECK_FAKE_HOME` (home dir used for discovery/hooks/shell-wrap; tests),
  `MANYDECK_TMUX_SOCKET` (default `manydeck`), `MANYDECK_BACKEND=pty|tmux|auto`,
  `MANYDECK_DEV_ORIGINS` (comma separated extra allowed browser origins, e.g. `http://localhost:5173` for the Vite dev server;
  their host is also accepted as `Host`). The Vite proxy must forward the token (cookie or `?token=`).
- `POST /api/shutdown` (token auth): graceful stop; used by `manydeck stop` (tmux sessions keep running).
- `GET /api/search`: `SearchHit.line` is the 1-based line number in `logs/<id>.log`, i.e. `lines[line-1]` of `GET /api/sessions/:id/log?tail=0`
  (`tail=0` returns the whole log). `tail` is capped at 50000.
- `POST /api/profiles` accepts `{name, command, args?, env?, tool?, color?, configDir?}` (source is forced to `manual`);
  `DELETE /api/profiles/:id` removes manual profiles and hides discovered ones (`hidden: true`).
- `POST/DELETE /api/shell-wrap` responds `{files, settings}`; `PATCH /api/settings` only accepts `sound`, `desktopNotifications`, `autoInstallHooks`.
- `POST /api/register` responds `{ok, session}`; `POST /api/hook` responds `{ok, tracked}`.
- WS: the `chat` message with `reset: true` carries the full transcript and is sent right after `replay` when the session has a transcript;
  later `chat` messages are incremental. `replay` for an ended session is the ANSI-stripped log tail (500 lines).
  Replay data begins with a clear-screen + clear-scrollback sequence (`ESC[H ESC[2J ESC[3J`) for tmux sessions, so clients should not
  need `term.reset()` first; scrollback history is included, and the cursor is positioned at the end.
- Session status when the process ends: `ended` with `statusReason` (`Exited (<code>)`, `Killed`, `Server stopped`); `exitCode` is only known for the pty backend.
  A Claude `SessionEnd` hook does NOT end a session (it maps to `idle`, `/clear` triggers one); only the process exiting does.
- tmux backend logs from `pipe-pane` raw output (`logs/<id>.raw`, deleted when the session ends) rather than the attach stream, so logs and
  status detection are exact and keep working while the server is down; offsets are persisted in `state.json` (`rawOffsets`).
- `state.json` shape: `{sessions: Session[], rawOffsets?: Record<string, number>}`.

### Added by the integration pass (all additive unless stated)
- **`GET /api/sessions/:id/log` now returns `{lines, startLine}`** (was `{lines}`): `startLine` is the 1-based line number of `lines[0]`, so
  `lines[hit.line - startLine]` is a search hit. `tail=0` gives the whole log (`startLine: 1`). The web LogPane uses it (and numbers lines from it).
- **Secrets**: `config.json` no longer stores discovered profile values. For discovered profiles only user overrides are persisted
  (`name`, `color`, `hidden`, `command`, `args`, `configDir`, plus an env diff as `envSet: {K: v}` / `envUnset: [K]`); everything else is recomputed by discovery on
  every start/rescan. Manual profiles are still stored whole. The first time a discovered profile is seen its colour is pinned in config so it cannot shift.
  Legacy configs that contain a full `env` for a discovered profile are migrated to a diff on the next scan.
  Env values whose key matches `/(KEY|TOKEN|SECRET|PASSWORD|AUTH)/i` are sent to the browser as `"••••"` (AppState, WS `profiles`, REST profile responses).
  `PATCH /api/profiles/:id` with `env[k] === "••••"` keeps the real value. Sessions are launched with the real values (server side only).
- **Discovery colours**: on a palette hash collision the next free palette colour is used (ids sorted), so up to 12 profiles always get distinct colours.
- **Shortcuts** (web only): all global shortcuts are Ctrl/Cmd+Shift+key so nothing a CLI uses is swallowed: `K` quick switcher (plain Cmd+K also on macOS), `F` log search,
  `A` next session needing attention, `B` toggle broadcast bar, `↓`/`↑` next/previous session. Everything else goes to xterm. (Replaces Ctrl+K, Alt+A/B, Alt+↑/↓.)
- **Forward popover** has a "Send now (press Enter)" checkbox (default off = paste without Enter); sent as `submit` in `POST /api/broadcast`.
- **Vite dev**: `web/vite.config.ts` reads port + token from `$MANYDECK_HOME/server.json` (override `MANYDECK_API`, `MANYDECK_TOKEN`) and adds the Bearer header to the
  `/api` and `/ws` proxy; run the server with `MANYDECK_DEV_ORIGINS=http://localhost:5173` and `npm --prefix web run dev`.
- **Status detector**: output that arrives within `echoMs` of a keystroke used to be discarded entirely, which could leave a session in `starting` forever
  (nothing ever set a baseline). The detector now remembers the last visible output of any kind for the `starting -> idle` decision.
  The server no longer treats xterm's own terminal replies (DA / CPR / focus / OSC colour answers) as user keystrokes (`isTerminalReport`).
- **pty backend** paste only wraps text in bracketed-paste markers when the program enabled DECSET 2004 (tracked from its output), like `tmux paste-buffer -p` does.
- **tmux**: `@md_title` is now really updated on rename (`set-option -t =md-<id>` never resolved); `fill-character ' '` is set so a second, larger attached terminal
  shows blank instead of dotted filler (tmux >= 3.4, ignored otherwise). A larger second client still sees a `│` edge at the window boundary (tmux behaviour).
- **Web**: a terminal that is open when its session ends re-attaches so the server replays the log (tmux's client otherwise wipes the screen with `[exited]`);
  toasts moved to the bottom-left (they covered the composer), max 3 visible.
- **Test fixtures**: `test/fixtures/fake-agent.mjs` gained `FAKE_AGENT_SETTINGS_HOOKS=1` (runs the hook commands found in `$CLAUDE_CONFIG_DIR/settings.json`, like Claude Code),
  `FAKE_AGENT_JSONL=1` (writes a Claude-style transcript under `$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/<uuid>.jsonl`, `transcript_path` in every hook payload) and
  enables/handles bracketed paste (DECSET 2004). Browser end-to-end test: `test/e2e/run.sh` (Python Playwright; not run by vitest).

### Watch-only external sessions (additive)
- `Session.origin` gains `'external'` and `Session.backend` gains `'none'`: a Claude session started outside manydeck, known only through its hooks.
  `POST /api/hook` without a known `sessionId` but with `payload.session_id` + `payload.transcript_path` finds or creates one (keyed by the Claude session id,
  id prefix `x`, profile matched by the transcript's config dir, title = cwd basename) and answers `tracked: true`.
- Status comes from hooks only (the detector's silence timers are not run), so an Esc-interrupt stays `working` until the next hook. A `SessionEnd` hook ends it;
  a later hook from the same Claude session revives the same entry (also after a server restart).
- No terminal, log or input: `POST /api/sessions/:id/input` answers 409, `replay` is a short notice, `DELETE` only dismisses it (it returns on its next hook).
  The web UI shows only the Chat tab with no composer and leaves these sessions out of broadcast and forward targets.
- Every poll (2 s) the server also reads Claude Code's own registry of running processes, `<configDir>/sessions/<pid>.json`
  (`pid`, `sessionId`, `cwd`, `name`, `status: idle|busy`, `kind`; internal format, seen with Claude Code 2.1.x; `listClaudeLiveSessions` in core).
  Running interactive sessions not yet known are listed at once (title = registry `name`, status from `status`), and a registry-listed external
  session whose process is gone is ended. Sessions that came only from hooks (no registry) are never ended by the scan.
  A registry session that turns out to be manydeck's own (its first hook reports the same Claude session id) has its external entry removed.
- `Settings.autoInstallShellWrap` (default true): on start the alias wrap is installed once when it is not installed yet. An explicit uninstall
  (CLI or `DELETE /api/shell-wrap`) sets it to false; an explicit install sets it back to true. Not changeable through `PATCH /api/settings`.
- Tools without hooks (codex, gemini, aider, opencode, cursor-agent): `src/server/procscan.ts` reads the process table (`ps`; PowerShell `Win32_Process` on Windows,
  at most every 10 s) and lists interactive processes not started by manydeck as external sessions keyed `pid-<n>`, with no `toolSessionId` or `transcriptPath`,
  status `idle` / reason "Running in your own terminal". They are removed (not kept as ended) when the process exits. cwd comes from `lsof` (macOS) or `/proc` (Linux); empty on Windows.
- Codex external sessions: the process is paired with the newest rollout file whose `session_meta.cwd` equals the process cwd
  (`findCodexRollout`, `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, last 14 days, one rollout per pid). That gives `toolSessionId`, `transcriptPath`
  (read by `readCodexTranscript`; `readTranscript` picks the reader by file name) and status from the last `task_started` / `task_complete` marker
  (`codexRolloutBusy`), followed on every scan (`ExternalInfo.pollStatus`). Format seen with codex-cli 0.173; no cwd on Windows, so no pairing there.
- `Session` gains `model`, `effort`, `contextTokens`, `contextWindow`, `contextWindowEstimated` (all optional), read every 3 s from the tail of the
  transcript when it changed (`readTranscriptMeta`). Claude Code: last non-sidechain assistant entry (`message.model`, `effort`, input + cache tokens); it does
  not record the window, so it is 1M when the profile's `settings.json` model contains `[1m]` or usage passed 200k, else 200k (`contextWindowEstimated`).
  Codex: `turn_context` (model, effort) and the last `token_count` event (`last_token_usage.input_tokens`, `model_context_window`).
- `POST /api/sessions/:id/image` (raw body, `image/png|jpeg|gif|webp`, max 25 MB) saves the image to `<MANYDECK_HOME>/uploads/<sessionId>/` and returns `{path}`;
  the folder is deleted with the session record. The web UI uploads an image pasted (or dropped) into the terminal and pastes its path without Enter;
  in the composer the path is inserted into the message.
- `POST /api/sessions/:id/file?name=<file name>` (raw body of any type, max 100 MB) saves the file as
  `<MANYDECK_HOME>/uploads/<sessionId>/<time>-<rand>/<cleaned name>` and returns `{path}`; deleted with the session record.
  The web UI now uses it for every dropped or pasted file (the `/image` route stays for compatibility). A drag carrying
  `text/uri-list` `file://` URLs (an editor's file tree) inserts those local paths without uploading.
- `POST /api/file-link {path, session?}` returns `{url}`: a `/api/file` link signed with an HMAC of path, session and
  expiry (1 hour) keyed by the server token. `GET|HEAD /api/file` with a valid signature needs no cookie or token (new
  tabs do not reliably get the SameSite=Strict cookie); folder listings sign their entry links the same way.
- `GET /api/file?path=<path>[&session=<id>]` (relative paths resolve in the session's cwd; a folder returns an HTML listing; a
  missing path returns 404 with a listing of its nearest existing folder, HEAD a bare 404) serves one existing file for viewing (cookie or token auth, like all of
  `/api`): known image, PDF, audio and video types as themselves, other text as `text/plain`, binary as a download;
  always `Content-Security-Policy: sandbox` and `nosniff`. The terminal links existing paths to it (checked with HEAD).
- `POST /api/sessions/:id/resume` restarts an ended session's conversation (`resumeArgs` of its `toolSessionId`) in the
  same session id and returns it; 409 if it is still running or has nothing to resume. The web Resume button uses it
  instead of creating a session. Whenever a conversation runs (resume, `resumeToolSessionId`, a hook naming it, or at
  server start) the other ended sessions with the same `toolSessionId` are removed.
- tmux sessions started from the dashboard use `remain-on-exit failed`: the poll reads a failed program's last screen,
  logs it if nothing was logged, ends the session with `exitCode` and `statusReason` `Exited (<code>): <last line>`,
  then kills it.
- tmux sessions: WS `output` carries the program's own output (the pipe-pane file, read as soon as the attach client
  shows activity), not the attach client's rendering, which redraws instead of scrolling and so dropped lines from
  terminals' scrollback. Before a `replay` snapshot the pending output is flushed to the other subscribers. `replay`
  carries the session's `cols`/`rows`, and `{t:'size', sessionId, cols, rows}` is sent to subscribers whenever a
  terminal resizes the session; terminals not on screen resize to it. Snapshots of a pane on the alternate screen
  switch the terminal to it and restore mouse modes. New sessions start at the size last reported by a terminal on
  screen (120x32 until one has reported).
- `DELETE /api/sessions/:id` on a running external (watch-only) session removes it and records its registry key in
  `state.json` `dismissed`; registry scans and hooks for it are ignored until the registry stops listing it (or its
  `SessionEnd` hook arrives), after which a new run is listed again.

