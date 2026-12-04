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

## Reproduce the user's real screen, not an idealised one
- **Pattern**: After two fixes, clicking a path still failed for the user. Tests had used a plain shell or a wide terminal; Claude Code breaks long lines itself at the screen width, so the path was cut in half on the user's (narrower) view, and bare file names were not handled at all. The user asked "did u test?".
  **Rule**: For terminal features, build a stand-in that reproduces the real program's output: alternate screen, mouse modes, lines hard-broken at the width, its prefixes (❯, ⏺, ⎿). Test at narrow widths and test every case the user mentions (full paths, names, folders). Before claiming a fix, read the user's pane (`tmux -L manydeck capture-pane -p -t md-<id>`) and run the parser on their exact line.
  **Date**: 2026-12-02

## Do not rely on the login cookie in tabs the dashboard opens
- **Pattern**: Clicked files opened fine in headless Chromium but showed `{"error":"unauthorized"}` in the user's Brave: the SameSite=Strict cookie was not sent to the new tab. The user pointed out other browsers can differ too.
  **Rule**: Anything opened in a new tab or window (or by another app) must carry its own permission, e.g. a signed, scoped, expiring URL. In browser tests, strip cookies from requests made by popups (`ctx.route` + `req.frame().page() !== page`) to emulate stricter browsers.
  **Date**: 2026-12-02

## Never resize a session as a side effect
- **Pattern**: Claude Code redraws on every terminal resize and leaves duplicated/cut-off lines. manydeck resized every session on each server restart (tmux attach at a default 120x32 with `window-size latest`), on reconnect (hidden panes re-attached with stale sizes), and when the message box grew. The user saw "jargon" in many sessions after a night of restarts.
  **Rule**: Only a terminal visible on screen may change a session's size; attach at the current window size otherwise. When changing layout, attach, reconnect or restart code, measure resizes with a SIGWINCH-logging session (`trap 'stty size >> log' WINCH`) and compare against the previous build.
  **Date**: 2026-12-02

## Test the failure path of every launch, and never add rows on retry
- **Pattern**: Resume created a new session each click and never removed the ended one. When `claude` was briefly broken (two Claude Code auto-updates ran at once), each click added an "Ended · Exited" row with no output, so the user saw the Ended count pile up with no reason.
  **Rule**: A retry or resume acts on the existing record, not a new one. Test start-up failures (a program that prints an error and exits at once) and check that the user can see why: tmux loses that output unless the pane is kept (`remain-on-exit failed`) and read before it is killed. When diagnosing, check `~/.npm/_logs` and which binary manydeck resolved (it can differ from the user's shell alias).
  **Date**: 2026-12-03

## A "fixed" rendering bug needs a test with the real program and the user's actual actions
- **Pattern**: 0.1.10 stopped resizes on restart, but the user still saw duplicated, cut-off text: they switch grid layouts, and every width change makes tmux rewrap the scrollback while Claude Code repaints only its screen. My stand-in program and the SIGWINCH counter never showed that.
  **Rule**: For terminal rendering bugs, reproduce with the real program (e.g. `claude --resume <id> --fork-session` in a throwaway tmux with `MANYDECK_HOME` pointed at an empty folder so hooks go nowhere) and with what the user actually does (layout switches, text size, new sessions). Read the user's pane history (`capture-pane -S -`) and look for the same lines at different widths. When reading xterm scrollback in a browser test, place rows by their real index: the last page's scroll position is clamped.
  **Date**: 2026-12-04

## Every action needs a "does it stay done" check
- **Pattern**: Dismiss on a watch-only session marked it ended, and the 2-second registry scan (and its hooks) revived it at once. The unit test only checked the state right after the click.
  **Rule**: For remove/dismiss/close actions, assert the result after the background loops have run (scans, hooks, a server restart, a page reload), not just right after the request. In browser tests, keep the source of updates running (hooks, registry file) while watching.
  **Date**: 2026-12-04

## Find where the data path loses information before patching what the user sees
- **Pattern**: Three releases (0.1.10, 0.1.12, 0.1.13) treated symptoms of terminal text being cut, duplicated or not scrolling: resize counts, clearing tmux history, rebuilding scrollback. The real cause was in the data path all along: browser terminals showed the tmux attach client's rendering, and tmux redraws instead of scrolling when output arrives in bursts, so lines never reached the browser's scrollback (300 lines at once: 27 arrived). The user had to tell me to stop circling.
  **Rule**: For "wrong text on screen" bugs, first measure each stage of the pipeline with a known input (numbered lines): program output → tmux → server stream → browser buffer. Fix the stage that loses data. Never ship a workaround that deletes user data (scrollback) to hide a symptom.
  **Date**: 2026-12-04
