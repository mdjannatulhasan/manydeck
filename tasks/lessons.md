# Lessons

## Dev and test safety
- **Pattern**: `node scripts/smoke.mjs` was run from inside a Claude Code session. The temp `MANYDECK_HOME` /
  `MANYDECK_FAKE_HOME` did not isolate it: the server inherited `CLAUDE_CONFIG_DIR` from the session and installed
  hooks (pointing at a deleted temp `hook.cjs`) into the real profile's `settings.json`.
  **Rule**: Before running anything that starts the manydeck server, check which variables can point it at real
  files (`env | grep -E 'CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_CLI_HOME'`), and after the run confirm that no
  `settings.json.manydeck-backup-*` appeared in `~/.claude*`. The server now ignores those variables when
  `MANYDECK_FAKE_HOME` is set (`discoveryEnvFor`); keep the test for it green.
  **Date**: 2026-12-02

## Web UI: per-session state
- **Pattern**: The message box under the terminal was one React component reused for whichever session was focused, so
  its unsent text stayed when the user switched sessions and could be sent to the wrong agent or account.
  **Rule**: Any component that holds input for a session gets `key={session.id}` (or keeps its state keyed by session id).
  Check this for every new input in the UI; sending to the wrong account is the problem manydeck exists to prevent.
  **Date**: 2026-12-02

## Testing terminal UI features
- **Pattern**: Clickable file paths passed a browser test in plain bash but did nothing in the user's Claude Code session, because Claude Code turns on mouse tracking and xterm then sends every click to the program.
  **Rule**: Test terminal mouse/keyboard features under the real agent's terminal modes too (mouse tracking `ESC[?1003h` + SGR, alternate screen), not only a plain shell. Check the user's pane with `tmux -L manydeck display -p '#{mouse_any_flag} #{alternate_on}'`.
  **Date**: 2026-12-02
