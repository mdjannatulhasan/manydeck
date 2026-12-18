# manydeck

One local web dashboard for all your AI coding-agent CLI sessions: several Claude Code accounts, Codex, Gemini, Aider, OpenCode, Cursor Agent, or any other terminal tool. Start it with `manydeck`, open the page, and see every session, what state it is in, and which one is waiting for you.

![manydeck dashboard with demo data](web/screenshots/desktop-main.png)

The screenshot shows demo data from the mock server (`web/mock/server.mjs`), not a real machine.

## The problem

If you run several agent sessions at once, especially under different accounts (personal, work, client), a few things go wrong:

- Terminals pile up and you lose track of which window belongs to which account or project.
- You type or paste a prompt into the wrong session, or the wrong account.
- An agent stops to ask a question or request permission, and nobody notices for twenty minutes.
- You close a terminal tab by accident, or your editor or terminal app restarts, and the agent dies in the middle of a long task.

manydeck puts every session in one page. Each session is a real terminal (xterm.js) with a coloured profile chip, so you always see which account you are talking to. Sessions that need you turn red and trigger a browser notification, a sound and a tab-title badge such as `(2) manydeck`. You can also send one prompt to many sessions, or forward a piece of one session's output to another.

Sessions keep running when you close the terminal tab they were started in, when VS Code or your terminal app restarts, and when manydeck itself restarts (on macOS and Linux, through tmux). Open the dashboard, or reattach from any terminal, and carry on where the agent is. A session ends only when you exit the agent or click Kill.

## Install and run

manydeck is on npm. It needs Node.js 20 or newer. `npx manydeck` runs it once without installing; install it globally (as below) for everyday use, because the alias wrap calls `manydeck` from your PATH.

Starting `manydeck` runs a server on `127.0.0.1` (random free port), prints a URL containing an access token, and opens it in your browser. Press Ctrl+C to stop it. `mdeck` is a short alias for the same command.

On first start manydeck scans your machine for agent CLIs and, by default, installs status hooks into your Claude Code profiles (a backup of each `settings.json` is written first) and adds one marked block to your shell rc files (also with a backup). Read [What manydeck changes on your machine](#what-manydeck-changes-on-your-machine) before running it on a machine you care about. To look first without changing anything, run `manydeck profiles`: it only lists what was found. To undo the hooks, run `manydeck hooks uninstall`.

### macOS

Tested on macOS (Apple silicon) with tmux 3.8 and Node 24.

```sh
brew install node tmux        # skip what you already have
npm install -g manydeck
manydeck
```

The first start also wraps your agent commands and aliases in zsh and bash, so that typing `claude`, `codex`, `gemini` or one of your aliases in any new terminal starts a tracked session. See [Alias wrap](#alias-wrap). To opt out: `manydeck shell uninstall`.

### Linux

Tested on Ubuntu with tmux 3.4 and Node 20 and 22. Prebuilt terminal binaries cover glibc systems on x64 and arm64; Alpine (musl) is not supported.

```sh
# tmux: pick the line for your distribution
sudo apt install tmux         # Debian, Ubuntu
sudo dnf install tmux         # Fedora
sudo pacman -S tmux           # Arch

npm install -g manydeck       # add sudo if your global npm folder needs it
manydeck
```

On a machine without a desktop browser, start with `manydeck start --no-open` and open the printed URL yourself. The server only listens on `127.0.0.1`.

### Windows

Experimental: the automated tests pass on Windows, but manydeck has not been used on a real Windows machine yet. Expect rough edges. Windows has no tmux, so sessions end when the server stops (see [Without tmux, and on Windows](#without-tmux-and-on-windows)). If you use WSL, follow the Linux steps inside WSL instead; that is the better-tested route.

In PowerShell or Windows Terminal:

```powershell
winget install OpenJS.NodeJS.LTS   # skip if you already have Node.js
npm install -g manydeck
manydeck
```

Agent CLIs installed as `.cmd` shims are launched through `cmd.exe`. If a CLI is not found, add the profile by hand in Settings with its full path.

### Update or remove

```sh
npm install -g manydeck@latest   # update
manydeck hooks uninstall      # remove the Claude Code hooks
manydeck shell uninstall      # remove the alias wrap, if you installed it
npm uninstall -g manydeck     # remove the command
```

Then delete `~/.manydeck` (on Windows `%USERPROFILE%\.manydeck`) if you no longer want the logs and settings.

## Requirements

- Node.js 20 or newer.
- macOS or Linux: tmux is recommended; without it manydeck still works, with the limits described below.
- Windows: runs without tmux (experimental, see above).

### With tmux (macOS, Linux)

Sessions live in tmux on a dedicated socket (`tmux -L manydeck`), one tmux session per dashboard session, named `md-<id>`. This gives you:

- Sessions survive a manydeck restart or crash. On start, the server re-adopts the running tmux sessions.
- Sessions started from your own terminal (`manydeck run ...`) appear in the dashboard with full control, and you can attach to any dashboard session from a terminal.
- Output is logged exactly, even while the server is down.

Your own tmux (default socket) is not touched.

### Without tmux, and on Windows

Without tmux (Windows, or macOS/Linux without tmux installed), each session is a child process of the server, run through a pseudo-terminal (`@lydell/node-pty`). Consequences:

- Stopping manydeck ends all its sessions. Their records and logs remain, and Claude Code sessions can be resumed from the New session dialog.
- Sessions that you start in your own terminal with `manydeck run` run directly in that terminal. The dashboard does not control them (there is no tmux session for it to adopt).
- Status detection relies on hooks (Claude Code) and output heuristics (everything else).

The Windows support passes its automated tests but has not been tested on a real Windows machine. See [Known limitations](#known-limitations).

## How profiles are discovered

A profile is one launchable identity: a tool plus command, arguments and environment, for example "Claude Office" = `claude` with `CLAUDE_CONFIG_DIR=~/.claude-office`. manydeck builds the list from these sources, in order:

1. Known agent CLIs on your PATH: `claude`, `codex`, `gemini`, `aider`, `opencode`, `cursor-agent` (on Windows `.cmd`, `.exe`, `.ps1` via PATHEXT).
2. Shell aliases and functions that call one of those tools, read from `~/.zshrc`, `~/.bashrc`, `~/.bash_aliases`, `~/.zshenv`, `~/.profile`, `~/.bash_profile`, `~/.config/fish/config.fish`, `~/.config/fish/functions/*.fish` and PowerShell profile files. Inline environment variables (`CLAUDE_CONFIG_DIR=...`, `CODEX_HOME=...`) and extra arguments are captured. One level of `source` is followed.
3. Wrapper scripts on PATH: small text files that exec a known tool with environment variables set.
4. Config directories that look real (they contain `settings.json`, `.credentials.json` or `projects/`) and are not already covered by a profile: `~/.claude`, `~/.claude-*`, `~/.config/claude*`, `~/.codex*`, `~/.gemini*`.

Profiles with the same tool, config directory, arguments and alias name are merged; for the same alias name the first source above wins. A profile name is derived from the alias or directory (`claude-office` becomes "Claude Office") and gets a stable colour.

Inline environment values are stored as they appear in your alias, including any API key you put there. They end up in `~/.manydeck/config.json` if you edit that profile.

Run `manydeck profiles` to see what was found. In the dashboard, Settings > Profiles lets you rename, recolour, edit environment variables, hide a profile, turn hooks on or off, and rescan.

### Adding a profile manually

If an alias was not detected (a shell function with complex logic, a tool wrapper in a language the parser does not read), add it in Settings > Profiles: name, command, arguments, environment variables, and for Claude Code the config directory. Manual profiles are saved in `~/.manydeck/config.json` and survive rescans. Deleting a discovered profile hides it; deleting a manual one removes it.

## Status colours and attention detection

| Colour | Status | Meaning |
| --- | --- | --- |
| Red, pulsing | `needs_input` | The agent asks a question or waits for a permission decision. |
| Yellow | `working` | The agent is producing output or running tools. |
| Green | `idle` | The agent finished and is ready for the next prompt. |
| Grey | `ended` | The process exited. |

On a transition into `needs_input` (and when work finishes) in a session you are not looking at, manydeck can show a browser notification, play a short beep, add `(n)` to the tab title and put a dot on the favicon. Sound and desktop notifications are toggles in Settings; the browser asks for notification permission once.

### Claude Code: hooks

For Claude Code profiles manydeck installs command hooks (`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SessionEnd`, `PermissionRequest`). A small dependency-free script, `~/.manydeck/hook.cjs`, posts each event to the local server. Once hooks have been seen for a session they are authoritative: a prompt submit or tool call means working, a permission request or a question notification means needs input, `Stop` means idle. Hooks also supply the Claude session id (used for resume) and the transcript path (used for the Chat tab).

Hook events are matched to a dashboard session through the `MANYDECK_SESSION_ID` environment variable, which manydeck sets in every session it starts. Claude Code runs started outside manydeck still run the hook script; the event is sent without a session id and the server does not attach it to any session.

### Other tools: output heuristics

For Codex, Gemini and everything else, and between hooks for Claude, manydeck watches the terminal output (ANSI stripped): sustained output means working; quiet output whose last lines match a prompt pattern (a numbered permission menu, "Do you want to", `(y/n)`, `[Y/n]`, "Allow", "Press Enter", "approve", "Waiting for your") means needs input; otherwise a few seconds of quiet means idle.

Limits of the heuristics, stated plainly:

- They are pattern matching, not understanding. A tool that phrases its question differently is shown as idle (green) while it waits for you.
- A text that happens to look like a prompt can show a false red.
- Long thinking pauses with no output can show as idle.
- The patterns for Codex and Gemini are best effort and have not been tuned against every version of those tools.

If a session is wrong, the terminal is always the source of truth.

## What manydeck changes on your machine

manydeck keeps its own files in `~/.manydeck` and makes two optional edits outside it. Each can be undone.

### 1. Claude Code hooks

Where: `<config dir>/settings.json` of each visible Claude profile (for the default profile, `~/.claude/settings.json`). Installed automatically on start when "auto install hooks" is on (the default), or with `manydeck hooks install`.

What: it adds hook entries whose command is `node "<home>/.manydeck/hook.cjs" <Event>`, and leaves every other setting and hook as it was. Before the first change it writes a backup next to the file named `settings.json.manydeck-backup-<timestamp>`. If `settings.json` is not valid JSON, manydeck refuses to write and reports an error.

Undo:

```sh
manydeck hooks uninstall            # all visible Claude profiles
manydeck hooks uninstall <profileId>
```

You can also turn hooks off per profile in Settings, switch off "auto install hooks" so they are not reinstalled, or restore the backup file by hand.

### 2. Shell alias wrappers (automatic, can be turned off)

On its first start manydeck installs the alias wrap, so that agents started from any terminal are tracked without a manual step. After `manydeck shell uninstall` (or Uninstall in Settings) it is not installed again until you run `manydeck shell install`. It writes `shell-init.sh` (bash, zsh), `shell-init.fish` and `shell-init.ps1` into `~/.manydeck`, and appends one block to the end of the existing rc files it finds: `~/.bashrc` (and `~/.bash_profile` on macOS or when there is no `.bashrc`), `~/.zshrc`, fish `config.fish`, and existing PowerShell profile files:

```sh
# >>> manydeck >>>
...a line that sources ~/.manydeck/shell-init.sh...
# <<< manydeck <<<
```

Undo: `manydeck shell uninstall` removes the block and the `shell-init.*` files. Deleting the block by hand has the same effect. Symlinked rc files are written through the link.

### 3. `~/.manydeck`

| Path | Content |
| --- | --- |
| `config.json` | profile overrides and manual profiles, templates, settings, recent folders |
| `server.json` | port, token, hook secret and pid of the running server (mode 0600) |
| `remote.json` | only with `manydeck remote on`: the Tailscale address, fixed port and token (mode 0600) |
| `state.json` | session metadata, for re-adopting tmux sessions and listing ended ones |
| `hook.cjs` | the hook script (rewritten on every start) |
| `shell-init.sh`, `.fish`, `.ps1` | alias wrappers |
| `logs/<sessionId>.log` | ANSI-stripped output of each session, used for search and history |
| `logs/<sessionId>.raw` | raw tmux output while a session is alive, deleted when it ends |

Logs are not rotated or deleted automatically. They contain whatever your agents printed, which may include secrets. Delete the directory to remove everything: after uninstalling hooks and shell wrappers, `rm -rf ~/.manydeck`.

manydeck also sets some tmux options on its own socket (`-L manydeck`) only: no status bar, mouse off, large scrollback, `escape-time 0`.

## CLI reference

```
manydeck [start] [--port <n>] [--no-open]   start the dashboard (or open the running one)
manydeck run <profileId> [-- args...]       run a profile in this terminal, tracked by the dashboard
manydeck profiles                           list discovered profiles
manydeck shell install|uninstall            add/remove alias wrappers in your shell rc files
manydeck hooks install|uninstall [profile]  add/remove Claude Code hooks
manydeck stop                               stop the running server (tmux sessions keep running)
manydeck remote on|off|status [--port <n>]  open the dashboard to your other devices over Tailscale (private)
manydeck --version | -v
manydeck --help | -h | help
```

- `manydeck --port 8080` works without the `start` word. `--port 0` (or no flag) picks a random free port.
- If a server is already running (per `server.json`), `manydeck start` prints its URL and opens it instead of starting a second one.
- `run` accepts a profile id, alias name or profile name (case-insensitive) and passes everything after `--` to the tool.
- `hooks install|uninstall` without a profile applies to all visible Claude profiles.

## Remote access from your phone or another computer

manydeck listens on this machine only. To reach it from elsewhere, use [Tailscale](https://tailscale.com): a private
network of the devices signed into your Tailscale account, nothing exposed to the internet.

1. Install Tailscale on this machine and on your phone (or laptop) and sign in to the same account on both.
2. `manydeck remote on`. The first time, Tailscale prints a link to enable its private HTTPS feature ("Serve") for
   your account; open it, enable it, and the command continues.
3. Restart the dashboard (`manydeck stop && manydeck`). From now on it keeps one port and one token across restarts.
4. Scan the QR code it printed (or `manydeck remote status`) with your phone and bookmark the page.

This runs `tailscale serve`, never `tailscale funnel`, so only your own Tailscale devices can connect, and they still
need the token. Anyone with the link and access to your Tailscale network can use every session, so treat it like a
password. `manydeck remote off` stops serving and forgets the fixed port and token.

## Using sessions from your own terminal

### `manydeck run`

```sh
cd ~/projects/api
manydeck run claude-office -- --model opus
```

This creates a tracked tmux session in the current directory running that profile, tells the dashboard (if it is running; otherwise it adopts the session later) and attaches your terminal to it. The session appears in the dashboard, marked as started from a terminal. Detach with the usual tmux key (Ctrl+b d) and it keeps running. Without tmux the command runs directly in your terminal.

### Alias wrap

With the alias wrap installed (it is by default), typing your normal alias (`claude-office`, or plain `claude`) in any new terminal runs `manydeck run <profile>` instead, so the session is tracked. The wrapper steps aside and runs the original command unchanged when:

- `manydeck` is not on your PATH (so use a global install),
- stdin or stdout is not a terminal (pipes, scripts),
- `MANYDECK_SESSION_ID` is already set (you are already inside a tracked session), or
- the invocation is non-interactive for that tool (for example `claude -p`, `claude mcp ...`, `codex exec ...`).

### Sessions started outside manydeck (watch-only)

A Claude Code session that you start the normal way, without manydeck, still shows up in the dashboard once it does something, because the hooks report it. It is watch-only: you see its status colour and its chat transcript, but there is no terminal view and you cannot type into it from the dashboard. Dismiss removes it from the dashboard for as long as that run lasts; it shows up again if you start it again later. manydeck cannot take over a terminal that another app owns. To control such a session, end it and start it again from the dashboard with New session > Resume.

Running sessions are found through the small file Claude Code keeps for each running process (`<config dir>/sessions/<pid>.json`), so idle ones are listed too, and a session disappears from the live list when its terminal is closed. That file format is internal to Claude Code and may change; if it does, sessions still appear on their next activity through the hooks.

Other tools (Codex, Gemini, Aider, OpenCode, Cursor Agent) have no hooks, so manydeck finds their running processes instead and lists them as watch-only too. For Codex it also reads the session's transcript file, which gives the chat and a working/finished status (not "needs input": the transcript does not say when Codex is waiting for an approval). Two Codex sessions started in the same folder can be paired with each other's transcript. Gemini, Aider, OpenCode and Cursor Agent are only shown as "running", with no status changes and no chat. On Windows the folder of such a session is not shown. For full status and control of any tool, start it through manydeck; with the alias wrap that happens by itself for every new terminal.

Limits for Claude Code: the status follows hooks, so a session interrupted with Esc can stay yellow until its next prompt.

`manydeck run <profile>` passes everything after the profile name to the tool, so `manydeck run claude-office --resume`, `--continue` or any other flag works as it does with the CLI itself.

### Plain tmux

```sh
tmux -L manydeck ls
tmux -L manydeck attach -t md-<id>
```

Use the same `MANYDECK_TMUX_SOCKET` name if you changed it. Detach with Ctrl+b d, not by exiting the tool.

## Features in the dashboard

- Sessions grouped by profile in the sidebar, ended ones collapsed at the bottom; rename inline, kill. An ended Claude Code session has a Resume button that restarts its conversation in the same row (no new row); a session that fails to start shows the program's error message as its status and in its terminal. An attention strip at the top lists sessions that need input, then recently finished unread ones.
- Terminal tab (xterm.js attached over WebSocket; several browser tabs can attach to the same session), Log tab, and for Claude Code sessions with a known transcript a Chat tab that renders the conversation as markdown and has its own input box. The header and input border use the profile colour.
- New session dialog: pick a profile, pick a folder (browse, type a path, recents, create a folder), a count (launch N sessions at once), an optional title and an optional initial prompt. A Resume tab lists earlier Claude Code sessions of a profile, read from `<config dir>/projects/*/*.jsonl`, and relaunches one with `--resume`.
- Cross-send:
  - Broadcast bar: type a prompt, choose targets (individual sessions, all idle sessions, all sessions of a profile) and send. Sending to more than one session asks for confirmation.
  - Forward: select text in a terminal or chat, choose "Forward to...", pick one or more sessions, optionally edit, send.
- Templates: saved prompts, managed in Settings and insertable from the broadcast bar.
- Search across all session logs, jumping to the matching line in the Log tab.
- Light and dark theme; works down to phone width.

### Grid and text size

The buttons at the right of the tab bar (1, 2, 3, 4, 6, 8) choose how many terminals are on screen. In a grid each cell
has its profile's colour; click a cell to select it, and the header and message box below follow that session. With
more live sessions than cells, the grid shows the group that contains the selected session, so picking any session in
the sidebar brings it on screen. Screens narrower than 760 px always show one session.

Each terminal has its own text size: hover it and use the small and large **A** buttons at its top right (8 to 28 px;
click the number to reset). Layout and sizes are remembered in this browser.

Changing the layout or the text size changes the width of the sessions on screen, as resizing a terminal window
would. Claude Code's normal display redraws only its screen when its width changes, which leaves a copy of the old
screen above it (in any terminal). With `"tui": "fullscreen"` in Claude Code's settings, it redraws cleanly at any
width and the mouse wheel scrolls its own history.

### Hiding a profile

**Hide** on a profile in Settings › Profiles removes the profile and all of its sessions from the dashboard: sidebar,
grid, attention strip, switcher, broadcast targets and notifications. The sessions keep running. A note at the bottom
of the sidebar counts the hidden sessions and opens Settings; untick **Hide** to bring them back.

### Model, effort and context

The header shows the git branch checked out in the session's folder and follows it while the session runs, so a
`git switch` shows within a second.

For Claude Code and Codex sessions the header shows the model and reasoning effort of the last reply, and a bar for how full the context window is (green, then yellow from 60 %, red from 85 %). Codex records its window size; Claude Code does not, so manydeck assumes 200k tokens unless the profile's `settings.json` selects a `[1m]` model or usage has already passed 200k, and marks the figure with `~`.

### Dropping and pasting files

Drag files or folders onto a session's terminal or into the message box (or paste copied files or a screenshot, or
pick files with the paperclip button next to Send) to insert their paths, without pressing Enter. In the message box
they go in at the cursor.

- **From your editor's file tree** (VS Code and others): the drag carries the real path, which is inserted as is.
- **From Finder, Explorer or a file manager**: a browser never reveals where a dropped file is stored, so manydeck
  saves a copy, keeping its name, under `~/.manydeck/uploads/<session>/` and inserts that path. Claude Code and Codex
  attach images given a path and can read any other file. The copies are deleted when you remove the session.
  Files up to 100 MB. A dropped folder is copied with its structure (up to 1000 files and 200 MB, leaving out hidden
  files and `node_modules`), and the copy's path is inserted.

Paths with spaces or shell characters are quoted.

### Opening files from the terminal

Click a path in a terminal to open it in a new browser tab: images, PDFs, audio, video and text are shown, other files
download, and a folder shows its contents. This works for:

- absolute, `~/` and Windows paths, quoted paths with spaces, and `file.ts:12` references;
- relative paths and file names (`src/app.ts`, `README.md`), looked up in the session's folder;
- paths cut over two lines, whether the terminal wrapped them or the program (Claude Code does) broke the line, also
  when the terminal has been widened since (Claude Code's classic screen keeps old lines as they were drawn).

It also works inside Claude Code, Codex and other programs that use the mouse: a click on a path opens it, every other
click still goes to the program. A full path that no longer exists opens the nearest folder that does. File names
are only clickable when the file exists. Nothing is run: HTML and scripts are shown as plain text.

### Keyboard shortcuts

All global shortcuts use Ctrl (Cmd on macOS) plus Shift so they do not collide with keys terminal programs need.

| Shortcut | Action |
| --- | --- |
| Ctrl/Cmd+Shift+K | quick session switcher |
| Ctrl/Cmd+Shift+F | search logs |
| Ctrl/Cmd+Shift+A | jump to the next session needing attention |
| Ctrl/Cmd+Shift+B | toggle the broadcast bar |
| Ctrl/Cmd+Shift+Down / Up | next / previous session |

The app shows the current shortcuts as hints on the relevant buttons.

## Security model

- The server binds to `127.0.0.1` only. It is not reachable from other machines.
- A random token is generated at every start. Open `http://127.0.0.1:<port>/?token=...`; the server sets an HttpOnly, SameSite=Strict cookie and redirects. API calls also accept `Authorization: Bearer <token>`. Tokens are compared in constant time.
- Requests whose `Host` header is not `127.0.0.1:<port>` or `localhost:<port>` are rejected (DNS rebinding), and state-changing requests and WebSocket connections with a different `Origin` are rejected.
- The hook endpoints use a separate secret (`hookSecret` in `server.json`, readable only by you), not the token.

Anyone who has the token URL can run commands as you: the dashboard is a remote control for shells and agents that can edit files and execute code. Treat the URL like a password. Do not paste it into chats or issue trackers, and do not expose the port through a tunnel, reverse proxy, port forward or shared dev container. There is no multi-user model and no TLS. `~/.manydeck/server.json` contains the token, so it is created with mode 0600; on a shared machine, other users with root can still read it.

## Environment variables

| Variable | Effect |
| --- | --- |
| `MANYDECK_HOME` | runtime directory (default `~/.manydeck`) |
| `MANYDECK_FAKE_HOME` | home directory used for profile discovery, Claude hooks and shell wrappers (default: your real home). Use a temp dir to try manydeck without touching `~/.claude` or rc files |
| `MANYDECK_TMUX_SOCKET` | tmux socket name (default `manydeck`) |
| `MANYDECK_BACKEND` | `auto` (default), `tmux` or `pty` |
| `MANYDECK_DEV_ORIGINS` | comma-separated extra browser origins allowed by the Origin/Host checks, for example `http://localhost:5173` for the Vite dev server |
| `MANYDECK_SESSION_ID` | set by manydeck inside every session; used by hooks and the alias wrapper. Do not set it yourself |

## Troubleshooting

**tmux not found.** Settings shows "pty backend (sessions end with the server)" instead of "tmux backend". Install tmux (see Requirements) and restart manydeck. Check with `tmux -V`.

**Sessions stay green/never turn red for Claude Code.** Check `manydeck profiles`: the profile should say `hooks:on`. If it says `hooks:off`, run `manydeck hooks install` and restart the Claude session (hooks are read when Claude starts). Check that `<config dir>/settings.json` is valid JSON and contains `manydeck` hook commands. Hooks only report for sessions started by manydeck (they need `MANYDECK_SESSION_ID`).

**Hooks not firing.** The hook script needs `node` on the PATH that Claude Code uses to run hooks, and the server must be running (it reads `~/.manydeck/server.json`). Make sure `MANYDECK_HOME` is the same in the terminal where you start Claude and for the server.

**My alias was not detected.** Add it manually in Settings > Profiles (command, arguments, environment). Functions with loops, conditionals or sourced files more than one level deep may not be parsed.

**Alias wrapper does nothing.** Terminals that were open before manydeck's first start do not have it: open a new one; check that `manydeck` is on your PATH (`which manydeck`; it must be installed globally, see [Install and run](#install-and-run)); check that the block is at the end of the rc file you actually use.

**"missing or invalid token" / 401.** Open the exact URL printed at start, including `?token=`. A new server run means a new token. `manydeck start` prints the URL of an already-running server.

**Port in use, stale `server.json`, "already running".** `manydeck stop`. If the process is gone, a stale `~/.manydeck/server.json` is ignored once its pid is dead. Use `--port <n>` to choose a port.

**tmux sessions left over.** `manydeck stop` stops only the server. List sessions with `tmux -L manydeck ls`, end all with `tmux -L manydeck kill-server`.

**Windows.** Run from a normal terminal (PowerShell, cmd or Windows Terminal). Agent CLIs installed as `.cmd` shims are launched through `cmd.exe`. Sessions end when the server stops. If a CLI cannot be found, add the profile manually with the full path.

## Development

```sh
git clone https://github.com/mdjannatulhasan/manydeck
cd manydeck
npm install
npm --prefix web install
npm run build         # tsc -> dist/, vite -> dist/web
```

Layout:

```
src/shared/   types shared by server, core and web (the contract)
src/core/     pure modules: discovery, hooks, shell wrapping, status detector, transcript/history parsers
src/server/   CLI, HTTP + WebSocket server, session manager, tmux and pty backends, persistence
web/          Vite + React + TypeScript + xterm.js UI (own package.json)
web/mock/     mock backend for UI work without the real server
test/         vitest tests (core, server) and test/fixtures/fake-agent.mjs
scripts/      build-web.mjs (used by the build) and smoke.mjs (end-to-end smoke test of dist/)
SPEC.md       design notes and contract changes
```

Run the server from source (use temp dirs so you do not touch your real configuration):

```sh
MANYDECK_HOME=/tmp/md-home MANYDECK_FAKE_HOME=/tmp/md-fake MANYDECK_TMUX_SOCKET=md-dev \
  npm run dev -- --no-open --port 4777
```

Web UI with hot reload, either against that server or the mock:

```sh
# terminal 2: real server on 4777 started as above, with the dev origin allowed
MANYDECK_DEV_ORIGINS=http://localhost:5173 ... npm run dev -- --no-open --port 4777
# terminal 3
npm --prefix web run dev          # http://localhost:5173, proxies /api and /ws to MANYDECK_API (default 127.0.0.1:4777)

# or without the real server
npm --prefix web run mock         # mock backend on :4777 (PORT=... to change, MOCK_STATIC=1 freezes statuses)
```

The Vite proxy forwards the token (cookie or `?token=`), so open `http://localhost:5173/?token=<token>` using the token printed by the server (for the mock server, see its console output).

Tests and checks:

```sh
npm test              # vitest: test/core and test/server (tmux tests are skipped when tmux is missing)
npm run test:e2e      # runs test/e2e/run.sh if the file exists
npm run typecheck
npm run smoke         # starts dist/ with temp dirs, runs a pty session, checks the log (run npm run build first)
```

Tests always use temp directories and `MANYDECK_HOME`; they must never touch the real `~/.claude*`, rc files or `~/.manydeck`.

Releasing: `npm publish` runs `prepack`, which builds the server and the web UI.

## Known limitations

- Windows (pty backend, `cmd.exe` shims, PowerShell wrapper) is experimental: it passes its automated tests but has not been tested on a real Windows machine. The fish and PowerShell wrappers, and zsh wrapping beyond basic cases, are likewise untested on real machines.
- Attention detection for Codex, Gemini and other tools is heuristic and best effort. Only Claude Code has hook-based, reliable detection, and only the Chat tab and Resume are Claude-specific.
- Without tmux, sessions die with the server.
- No remote access: localhost only, by design. There is no authentication beyond the token and no TLS, so remote use over a tunnel is unsupported and unsafe.
- Alias discovery is a parser, not a shell. Anything dynamic in an alias or function is not evaluated.
- Logs are not rotated.
- One user per machine and server; the state is not shared across machines.

## License

MIT. See [LICENSE](LICENSE).
