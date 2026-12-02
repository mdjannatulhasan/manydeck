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
