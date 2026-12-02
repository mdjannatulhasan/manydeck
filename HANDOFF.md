# manydeck — handoff

Written 2026-12-02 for whoever continues this (a person or another Claude session). Read this first,
then `SPEC.md` (design and contract) and `README.md` (user-facing behaviour).

## What this is

A local web dashboard (`npx manydeck`) for running many AI coding-agent CLI sessions from one page:
several Claude Code accounts (the owner uses three aliases: Claude Personal, Claude Office, Claude
Studio), Codex, Gemini and others. It solves two problems: sending a message to the wrong account's
terminal, and not knowing which session is waiting for input.

Owner: Munna (GitHub `mdjannatulhasan`). Intended repo: `mdjannatulhasan/manydeck`. Version 0.1.0, MIT.

## State right now

- Built and passing on Linux (Node 22, tmux 3.4): typecheck, 178 vitest tests, production build,
  and a 202-assertion browser end-to-end run against the real server.
- Two commits on `main` plus this handoff commit. Nothing is pushed: the build session could not create
  a GitHub repo or push (GitHub account not linked there).
- Not published to npm. The name `manydeck` was free on npm on 2026-12-02.
- Never run on macOS or Windows, and never run against the real Claude Code, Codex or Gemini CLIs.
  All tests use `test/fixtures/fake-agent.mjs`, a stand-in that prints prompts and fires hook events.

## Decisions the owner made (do not reopen without asking)

| Topic | Decision |
|---|---|
| Stack | Node/TypeScript, npm distribution, React + xterm.js UI |
| Platforms | macOS, Linux, native Windows |
| Session view | Real terminal, plus a chat view where a transcript exists |
| Own-terminal sessions | Must appear with full control, via tmux |
| Alias handling | Auto-scan plus editable profiles; aliases auto-wrapped so typing one runs it tracked |
| Attention detection | Claude Code hooks, installed automatically, plus output heuristics for other tools |
| Status colours | Red pulsing needs input, yellow working, green idle, grey ended; browser notification and sound |
| Cross-send | Broadcast box with target picker, and forward-selection |
| Access | 127.0.0.1 only, random port, token in URL |
| Layout | Sidebar, focused session, attention strip on top |
| v1 extras | Folder picker, persistence/resume, searchable logs, prompt templates |

One default was chosen by the builder, not the owner, and is open to change: forwarded text is pasted
without pressing Enter (a "Send now" checkbox exists). The alias wrap was opt-in at first; the owner asked on
2026-12-02 for everything to work automatically, so it now installs itself on first start
(`manydeck shell uninstall` turns it off for good).

## How it works (short)

- `src/shared/types.ts` — the contract: data shapes, REST bodies, WebSocket messages.
- `src/core/` — pure modules: `discovery.ts` + `shellparse.ts` (find profiles by statically parsing rc
  files, PATH, wrapper scripts, config dirs; nothing is executed), `hooks.ts` + `hookScript.ts` (edit
  each Claude profile's `settings.json`; `hook.cjs` posts events to the server), `shellwrap.ts` (alias
  wrappers), `status.ts` (hook events plus output heuristics → status), `chat.ts` (Claude JSONL
  transcripts, history, resume args).
- `src/server/` — `cli.ts` (commands), `server.ts`, `app.ts` (REST and guards), `ws.ts`,
  `sessions/tmux.ts` and `sessions/pty.ts` (backends), `sessions/manager.ts` (registry, status,
  logs, adoption, chat tailing), `profiles.ts`, `store.ts`, `logs.ts`.
- `web/` — Vite + React UI, built to `dist/web`. `web/mock/server.mjs` is a fake backend for UI work.
- Sessions live in tmux on a dedicated socket (`tmux -L manydeck`), named `md-<id>`, so they survive
  server restarts and can be attached from any terminal. Without tmux (Windows) they are node-pty
  children of the server and end with it.
- Runtime files are in `~/.manydeck` (`config.json`, `server.json`, `state.json`, `hook.cjs`,
  `shell-init.*`, `logs/`).

`SPEC.md` section "Contract changes" lists every deviation from the original plan; read it before
changing the API.

## Run and test

```
npm install
npm run build          # tsc -> dist/, vite -> dist/web (installs web deps if missing)
npm run typecheck
npm test               # vitest: test/core + test/server
bash test/e2e/run.sh   # browser e2e; needs python3 + playwright + chromium, and tmux
node scripts/smoke.mjs # start server, one pty session, stop
npm install -g .       # then: manydeck
```

**Safety when developing:** a normal start discovers real profiles and writes hooks into their
`settings.json`. For any dev or test run set all three:
`MANYDECK_HOME=<temp dir> MANYDECK_FAKE_HOME=<temp dir> MANYDECK_TMUX_SOCKET=<unique name>`.
The test suites already do this.
When `MANYDECK_FAKE_HOME` is set the server also ignores an inherited `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and
`GEMINI_CLI_HOME` (added after a smoke run from inside a Claude Code session wrote hooks into the real profile).

## What manydeck changes on a user's machine

1. Hooks in each discovered Claude profile's `settings.json`, on first start. A backup
   `settings.json.manydeck-backup-<timestamp>` is written first. Undo: `manydeck hooks uninstall`.
2. Only if the alias wrap is installed: one marked block (`# >>> manydeck >>>` … `# <<< manydeck <<<`)
   at the end of existing shell rc files, with a backup. Undo: `manydeck shell uninstall`.
3. The `~/.manydeck` directory.

## Next steps, in order

1. **Push to GitHub.** Create an empty repo `mdjannatulhasan/manydeck` (no README or licence), then:
   ```
   git remote add origin git@github.com:mdjannatulhasan/manydeck.git
   git push -u origin main
   ```
   If starting from the zip (no git history): `git init && git add -A && git commit -m "manydeck 0.1.0"` first.
2. **Watch the first CI run** (`.github/workflows/ci.yml`: ubuntu, macos, windows × Node 20, 22). It has
   never run. Likely Windows failures, none of them tmux-related:
   - `test/server/helpers.ts` `createBashProfile` uses `bash`; a WSL `bash.exe` can shadow Git Bash.
     Fix: use `process.execPath` with a tiny script, or skip on win32.
   - `test/core/shellwrap.test.ts` "writes through symlinked rc files" needs symlink privileges; add `skipIf(win32)`.
3. **First real run on the Mac** (`brew install tmux`, Node 20+). Check, in this order:
   - `manydeck profiles` lists Personal, Office and Studio with the right `CLAUDE_CONFIG_DIR`. If an
     alias is missed, run `type <alias>` and add that style to `test/core/discovery.test.ts` and
     `shellparse.ts`; meanwhile add the profile by hand in Settings.
   - Start one session per profile; confirm the hooks fire with real Claude Code: yellow while working,
     red on a permission prompt, green when finished.
   - `manydeck shell install`, open a new zsh terminal, type the alias, and confirm the session appears
     in the dashboard. The zsh wrapper has only been checked as generated text; bash was run for real.
   - Browser notification and sound (untested: headless Chromium has no permission for them).
4. **Check Codex and Gemini against the live CLIs.** Their prompt patterns in `src/core/status.ts` and
   resume arguments in `src/core/chat.ts` are best-effort and were written from memory.
5. **Publish:** `npm publish` (runs `prepack`, which builds). Tarball is about 240 KB.

## Known limits

- Windows and the no-tmux path are covered only by a pty smoke test on Linux.
- fish and PowerShell alias wrappers are generated but untested.
- Without hooks, the detector can mark a session "needs input" when an agent merely writes a sentence
  like "Do you want to…?" in its output.
- Discovery cannot see aliases produced by shell computation (`$(...)`) or by plugin frameworks beyond
  `~/.oh-my-zsh/custom/*.zsh`.
- tmux sessions report no exit code. tmux older than 3.4 shows dotted filler when two terminals of
  different sizes attach.
- After a server restart, adopted sessions show "Starting" for about 3 seconds.
- Secret-looking env values (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `AUTH`) are masked in the UI and not
  written to `config.json`, but they are still in the session's process environment, as intended.
- No remote or LAN access by design. Anyone holding the token URL has shell access; do not tunnel it.
- The web bundle is one 590 KB chunk (169 KB gzip); no code splitting.
- node-pty prebuilds cover macOS, Linux (glibc) and Windows on x64 and arm64; not Alpine/musl or 32-bit.

## Prompt to continue in another Claude session

> Continue work on manydeck in this folder. Read HANDOFF.md, then SPEC.md and README.md. Start with
> "Next steps" item 3: run it for real on this machine and fix what differs from the Linux test run.
> For any dev or test run set MANYDECK_HOME, MANYDECK_FAKE_HOME and MANYDECK_TMUX_SOCKET to temp values
> so my real Claude settings and shell rc files are not touched; only a normal `manydeck` start should
> touch them. Keep `npm run typecheck`, `npm test` and `bash test/e2e/run.sh` green.
