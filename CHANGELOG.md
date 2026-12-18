# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.17] - 2026-12-18

### Fixed

- The folder list in the New session dialog squashed its rows when a folder held many subfolders, cutting the names
  off and pushing out their icons (46 folders: 8 px rows). Rows keep their height and the list scrolls; long names
  end in an ellipsis and show in full on hover.

## [0.1.16] - 2026-12-18

### Added

- `manydeck remote on|off|status`: open the dashboard to your phone or other computers over Tailscale (`tailscale
  serve`, private to your Tailscale devices, never `funnel`). The dashboard then keeps one port and one token across
  restarts, and prints the link with a QR code to scan.
- The session header shows the git branch of the session's folder (a short commit id when detached) and follows it
  live: a checkout or switch shows within a second.
- A paperclip button next to Send picks files to attach, the same way a dropped file is added (on a phone this
  includes photos).
- Folders can be dropped onto a terminal or into the message box: the folder is copied under the session with its
  structure (up to 1000 files and 200 MB, without hidden files and `node_modules`), and the copy's path is inserted.

### Fixed

- The login link opened from a QR scanner, a chat app or Brave's link forwarding showed "missing or invalid token".
  The login cookie was SameSite=Strict, which browsers withhold on the redirect that follows a link opened from
  outside; it is now SameSite=Lax (requests that change anything are still refused by the host and origin checks).
- Touch scrolling on phones stopped dead when the finger lifted, and did nothing at all in Claude Code sessions
  (mouse tracking on). The history now follows the finger and keeps coasting after a flick.
- A file path cut over two lines was not clickable after the terminal had been widened: Claude Code's classic screen
  keeps old lines as they were drawn, so the cut no longer sat at the right edge. A path whose first part the terminal
  had also wrapped is now rejoined in full too.

## [0.1.15] - 2026-12-04

### Fixed

- Every `claude -p` run (scripts, the Agent SDK, tools that call Claude in the background) appeared in the dashboard as
  a watch-only session with an empty chat. Claude Code registers them like sessions, marked `entrypoint: "sdk-cli"`;
  they are now skipped.

## [0.1.14] - 2026-12-04

### Fixed

- Terminals lost output: when much arrived at once, only the last screenful reached the terminal's scrollback, so
  the history above stayed frozen and the newest lines were missing until the session was reopened (300 lines
  printed at once: 27 reached the terminal). Terminals showed tmux's rendering of the screen, which redraws instead
  of scrolling. They now get the program's own output, the same bytes the log records, so every line arrives and the
  terminal keeps its own scrollback. Typing is as fast as before.
- Terminals not on screen follow the session's size (the server sends it), so output they receive while hidden is
  laid out as the program wrote it.
- 0.1.12 and 0.1.13 cleared a Claude Code session's scrollback after a width change; that is removed. Nothing in the
  terminal is cleared any more.
- A full-screen program (Claude Code with `"tui": "fullscreen"`) showed an empty terminal after a reload or when
  shown again; its screen and mouse modes are now restored, so the mouse wheel scrolls it.
- Esc, ↑/↓ and Ctrl+letter keys (except Ctrl+C/V/Z/Y) typed in an empty message box now go to the session, so a
  queued Claude Code message can be sent now with Ctrl+X Ctrl+S, or the agent interrupted with Esc, without
  clicking into the terminal first.

## [0.1.13] - 2026-12-04

### Fixed

- Dismiss on a watch-only session (one running in your own terminal) did not remove it: the row turned "ended" and
  the next scan of running Claude Code sessions, or the session's next hook, brought it straight back as active.
  Dismiss now removes the row, and the session stays out of the dashboard while that run lasts, across manydeck
  restarts too. If you start that conversation again later, it shows up again.

## [0.1.12] - 2026-12-04

### Fixed

- Claude Code sessions still filled up with duplicated, cut-off and rewrapped text after switching the grid layout
  (or anything else that changes a terminal's width). tmux rewraps a session's scrollback to the new width, and Claude
  Code repaints only its screen, so every width change left another copy of the old screen behind. After a width
  change, a Claude Code session's scrollback is now cleared once the repaint has settled and open terminals reload it,
  so only the clean repaint remains. Earlier output in that terminal goes with it; the Chat tab keeps the whole
  conversation. Other programs keep their scrollback. A height change does not leave copies and clears nothing.
- New sessions started at 120x32 and were resized as soon as they were shown. They now start at the size the
  dashboard's terminal last had.

## [0.1.11] - 2026-12-03

### Fixed

- Resume on an ended session added a new row every time and left the ended one behind, so the Ended list piled up
  (and kept piling when the resumed session failed to start). Resume now restarts the conversation in the same row,
  which leaves the Ended list. Other ended rows of a conversation that is running again (resumed here, from the New
  session dialog or in your own terminal) are removed, including ones left by earlier versions.
- A session whose program failed at once (for example while Claude Code was half-way through updating itself, or a
  conversation that cannot be resumed) showed only "Exited", with an empty terminal. Its error message is now kept: it
  shows as the status, e.g. `Exited (1): No conversation found with session ID: …`, and in the terminal and log.

## [0.1.10] - 2026-12-02

### Fixed

- Claude Code sessions filled up with duplicated and cut-off lines. Every manydeck restart resized every running
  session to 120x32 and back (the server attached at a default size, and background terminals re-attached with stale
  sizes), and Claude Code redraws on each resize. Now only the terminal on screen sets a session's size; attaching
  keeps the current size.
- Typing a multi-line message made the terminal shorter, another resize. The message box now grows upward over the
  terminal.

## [0.1.9] - 2026-12-02

### Fixed

- A clicked file opened as `{"error":"unauthorized"}` in Brave (and other browsers that do not send the login
  cookie to tabs opened by a page). Each clicked path now gets a signed link valid for that path only, for an hour,
  so it opens in any browser; links inside a folder listing are signed the same way.

## [0.1.8] - 2026-12-02

### Fixed

- A path that Claude Code broke over two lines (narrow view, grid, larger text) opened as its first half and failed.
  Both halves now open the whole path.

### Added

- Relative paths and file names in a terminal (`src/app.ts`, `README.md`) are clickable, resolved in the session's
  folder.
- Clicking a folder path shows the folder's contents; a missing path opens the nearest existing folder instead of an
  error.

## [0.1.7] - 2026-12-02

### Fixed

- Clicking a file path did nothing in Claude Code, Codex and other programs that turn on mouse tracking: xterm sent
  the click to the program instead of opening the link. Clicks on a file path are now handled first; all other
  clicks still reach the program.

## [0.1.6] - 2026-12-02

### Added

- Click a file path in a terminal to open the file in a new browser tab (images, PDFs, media and text are shown,
  other files download). Works for paths that wrap over several lines, quoted paths with spaces, `~/` and Windows
  paths, and `file:line` references. Only paths to existing files are linked.

## [0.1.5] - 2026-12-02

### Added

- Drop any file (not only images) onto a terminal or the message box to insert its path. Files dragged from an
  editor's file tree insert their real path; files from Finder or Explorer are copied under the session (keeping
  their name) and that path is inserted. The terminal shows an outline while you drag over it.

### Changed

- Inserted paths are quoted when they contain shell characters such as parentheses, not only spaces.

## [0.1.4] - 2026-12-02

### Added

- Grid view: show 2, 3, 4, 6 or 8 terminals at once, picked from the tab bar. Click a cell to select that session.
- Per-terminal text size, with smaller, larger and reset buttons on each terminal. Remembered in the browser.

### Fixed

- **Hide** on a profile in Settings only removed it from the New session dialog; its running sessions stayed in the list. Hiding a profile now hides its sessions everywhere (sidebar, grid, attention strip, switcher, broadcast, notifications), and unhiding brings them back. The sidebar shows how many sessions are hidden.

## [0.1.3] - 2026-12-02

### Fixed

- The message box under a session kept its unsent text when you switched to another session, so a half-typed message could be sent to the wrong agent. Each session now has its own draft.

## [0.1.2] - 2026-12-02

### Added

- Session header shows the model, reasoning effort and how full the context window is (Claude Code and Codex, read from their transcripts).
- Pasting or dropping an image into a session's terminal, or pasting one into the message box, attaches it: the image is saved locally and its file path is pasted.

## [0.1.1] - 2026-12-02

### Changed

- README, npm and GitHub descriptions now say that sessions keep running when the terminal tab that started them is closed, or when the editor, terminal app or manydeck restarts.
- Demo data and the README screenshot use generic profile names.

## [0.1.0] - 2026-12-02

Initial release.

### Added

- Local web dashboard (`npx manydeck`) for managing many AI coding-agent CLI sessions from one page, bound to `127.0.0.1` with a random token, Host and Origin checks.
- Profile discovery from agent CLIs on PATH (claude, codex, gemini, aider, opencode, cursor-agent), shell aliases and functions (bash, zsh, fish, PowerShell), wrapper scripts and Claude/Codex/Gemini config directories; manual profiles, rename, colour, environment editing and hiding.
- Sessions as real terminals (xterm.js). tmux backend on macOS/Linux (dedicated `tmux -L manydeck` socket; sessions survive server restarts and are re-adopted) and a node-pty backend for Windows or when tmux is missing.
- Attention detection: Claude Code hooks (installed automatically with a `settings.json.manydeck-backup-<timestamp>` backup, removable) plus terminal-output heuristics for all tools. Red/yellow/green/grey status, browser notifications, sound and tab-title badge.
- Claude Code chat view from transcripts, history listing and resume.
- Cross-send: broadcast to selected, idle or per-profile sessions; forward selected output to other sessions; saved prompt templates.
- Full-text search across session logs.
- New-session dialog with folder picker, multi-session launch, initial prompt.
- CLI: `manydeck [start]`, `run`, `profiles`, `shell install|uninstall`, `hooks install|uninstall`, `stop`; optional shell alias wrappers so that typing an alias in any terminal runs it as a tracked session.
- Keyboard shortcuts: quick switcher, log search, jump to attention, broadcast toggle, next/previous session.
- npm packaging (built `dist/` with web UI), CI on Linux, macOS and Windows with Node 20 and 22, and an end-to-end smoke script.
