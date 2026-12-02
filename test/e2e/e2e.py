#!/usr/bin/env python3
"""manydeck end-to-end test: real server + real tmux + real browser (Playwright/Chromium) + fake agent CLIs.

Run through test/e2e/run.sh (builds first). Every run starts from a clean temp world; nothing touches the real
~/.manydeck, ~/.claude* or rc files. Exit status is non-zero when any assertion fails.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import signal
import sys
import time
import traceback
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from lib import ROOT, Env, PtyProc, free_port, strip_ansi, wait_for  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

SHOTS = ROOT / 'test' / 'e2e' / 'screenshots'
RESULTS: list[tuple[str, bool, str]] = []
CURRENT: list = [None]  # the active Ctx, for failure screenshots
CHROMIUM_ARGS = ['--no-sandbox', '--disable-dev-shm-usage']


def check(name: str, ok, detail: str = '') -> bool:
    ok = bool(ok)
    RESULTS.append((name, ok, detail))
    print(f"  {'PASS' if ok else 'FAIL'}  {name}" + (f'   [{detail}]' if detail and not ok else ''), flush=True)
    if not ok and CURRENT[0] is not None and sum(1 for r in RESULTS if not r[1]) <= 25:
        CURRENT[0].shot('FAIL-' + re.sub(r'[^a-z0-9]+', '-', name.lower())[:60])
        try:
            print('        sessions:', [(x['title'], x['status'], x.get('statusReason')) for x in CURRENT[0].state()['sessions']][:12])
        except Exception:  # noqa: BLE001
            pass
    return ok


class Ctx:
    """Shared mutable state across steps."""

    def __init__(self, env: Env, args) -> None:
        self.env = env
        self.args = args
        self.server = None
        self.pw = None
        self.browser = None
        self.context = None
        self.page = None
        self.ws_urls: list[str] = []
        self.console_errors: list[str] = []
        self.failed_requests: list[str] = []
        self.ignore_errors = False
        self.sessions: dict[str, str] = {}  # title -> id

    # ---- browser -----------------------------------------------------------------------------------
    def open_page(self, url: str):
        if self.context:
            self.context.close()
        self.context = self.browser.new_context(viewport={'width': 1440, 'height': 900}, accept_downloads=False)
        self.context.grant_permissions([], origin=url.split('/?')[0])
        page = self.context.new_page()
        page.on('console', lambda m: (m.type == 'error' and not self.ignore_errors) and self.console_errors.append(f'{m.text} @ {m.location.get("url", "")}'))
        page.on('pageerror', lambda e: self.console_errors.append(f'pageerror: {e}'))
        page.on('requestfailed', lambda r: (not self.ignore_errors) and self.failed_requests.append(f'{r.method} {r.url} {r.failure}'))
        page.on('response', lambda r: (not self.ignore_errors and r.status >= 400) and self.failed_requests.append(f'{r.status} {r.request.method} {r.url}'))
        page.on('websocket', lambda w: self.ws_urls.append(w.url))
        page.goto(url)
        page.wait_for_selector('.app', timeout=15000)
        self.page = page
        return page

    def shot(self, name: str) -> None:
        if not self.page:
            return
        SHOTS.mkdir(parents=True, exist_ok=True)
        try:
            self.page.screenshot(path=str(SHOTS / f'{name}.png'))
        except Exception as e:  # noqa: BLE001
            print('   (screenshot failed)', e)

    # ---- api ---------------------------------------------------------------------------------------
    def api(self, method: str, path: str, **kw):
        r = self.context.request.fetch(self.server.base + path, method=method, **kw)
        try:
            body = r.json()
        except Exception:  # noqa: BLE001
            body = r.text()
        return r.status, body

    def state(self) -> dict:
        return self.api('GET', '/api/state')[1]

    def session(self, title: str) -> dict | None:
        return next((s for s in self.state()['sessions'] if s['title'] == title), None)

    def sid(self, title: str) -> str:
        return self.session(title)['id']

    def status_of(self, title: str) -> str | None:
        s = self.session(title)
        return s and s['status']

    def log_text(self, title: str) -> str:
        return '\n'.join(self.api('GET', f'/api/sessions/{self.sid(title)}/log?tail=0')[1]['lines'])

    # ---- ui ----------------------------------------------------------------------------------------
    def row(self, title: str):
        return self.page.locator('.sb-list .row', has=self.page.locator('.row-title', has_text=title)).first

    def select(self, title: str) -> None:
        self.row(title).locator('.row-main').click()
        self.page.wait_for_function('t => document.querySelector(".sv-title")?.textContent === t', arg=title, timeout=5000)

    def term_text(self) -> str:
        return self.page.locator('.term-wrap:visible .xterm-rows').inner_text()

    def term_has(self, pattern: str, timeout: float = 10) -> bool:
        return bool(wait_for(lambda: re.search(pattern, self.term_text()), timeout))

    def type_term(self, text: str, enter: bool = True) -> None:
        self.page.locator('.term-wrap:visible .xterm').click()
        self.page.keyboard.type(text, delay=15)
        if enter:
            self.page.keyboard.press('Enter')

    def row_status(self, title: str) -> str | None:
        cls = self.row(title).get_attribute('class') or ''
        m = re.search(r'st-(\w+)', cls)
        return m.group(1) if m else None

    def wait_row(self, title: str, status: str, timeout: float = 15) -> bool:
        return bool(wait_for(lambda: self.row_status(title) == status, timeout, 0.1))


STEPS: list = []


def step(fn):
    STEPS.append(fn)
    return fn


# =====================================================================================================
@step
def discovery(c: Ctx) -> None:
    print('\n[1] discovery + hook auto-install')
    page = c.page
    st = c.state()
    names = {p['name']: p for p in st['profiles']}
    want = ['Claude Personal', 'Claude Office', 'Claude Telaeris', 'Codex', 'Gemini']
    check('discovery lists Claude Personal/Office/Telaeris/Codex/Gemini', all(n in names for n in want), str(sorted(names)))
    cols = [names[n]['color'] for n in want if n in names]
    check('the five profiles have distinct colours', len(set(cols)) == 5, str(cols))
    check('profiles carry the right CLAUDE_CONFIG_DIR', all(names[f'Claude {n.title()}']['env'].get('CLAUDE_CONFIG_DIR', '').endswith(f'.claude-{n}') for n in ('personal', 'office', 'telaeris')),
          str({n: names[n]['env'] for n in names if n.startswith('Claude')}))
    for n in ('personal', 'office', 'telaeris'):
        d = c.env.home / f'.claude-{n}'
        cfg = json.loads((d / 'settings.json').read_text())
        hooks = cfg.get('hooks', {})
        ok = all(e in hooks and any('hook.cjs' in h['command'] for g in hooks[e] for h in g['hooks']) for e in ('SessionStart', 'UserPromptSubmit', 'Notification', 'Stop', 'PreToolUse', 'PostToolUse'))
        check(f'hooks auto-installed into .claude-{n}/settings.json', ok)
        check(f'... user settings preserved in .claude-{n}', cfg.get('model') == 'fake-opus' and cfg.get('permissions', {}).get('allow') == ['Bash(ls:*)'])
        check(f'... backup written for .claude-{n}', len(list(d.glob('settings.json.manydeck-backup-*'))) == 1)
    check('state reports hooksInstalled for claude profiles', all(p.get('hooksInstalled') for p in st['profiles'] if p['tool'] == 'claude'))
    cfgfile = c.env.md / 'config.json'
    c.server_cfg_before = cfgfile.read_text() if cfgfile.exists() else ''
    page.wait_for_selector('.empty-main')
    c.shot('01-empty')


@step
def new_session_dialog(c: Ctx) -> None:
    print('\n[2] new-session dialog, folder picker, launch')
    page = c.page

    def open_dialog():
        page.locator('button.new-btn').click()
        page.wait_for_selector('.pcards')

    def pick(profile: str, folder_chain: list[str], count: int, title: str):
        open_dialog()
        page.locator('.pcard', has_text=profile).click()
        page.get_by_role('button', name='Home', exact=True).click()
        for sub in folder_chain:
            page.locator('.fp-item', has_text=sub).first.click()
        want_path = str(c.env.home) + ''.join('/' + x for x in folder_chain)
        wait_for(lambda: page.locator('input[aria-label="Folder path"]').input_value() == want_path, 5)
        path = page.locator('input[aria-label="Folder path"]').input_value()
        page.locator('input[type=number]').fill(str(count))
        page.get_by_placeholder('e.g. Fix login bug').fill(title)
        return path

    # profile cards: coloured
    open_dialog()
    cards = page.locator('.pcard')
    check('dialog shows a card for every profile', cards.count() >= 5, str(cards.count()))
    c.shot('02-new-session-dialog')
    page.keyboard.press('Escape')
    page.wait_for_selector('.pcards', state='detached')

    path = pick('Claude Office', ['work', 'alpha'], 2, 'office-job')
    check('folder picker navigated Home > work > alpha', path == str(c.env.work / 'alpha'), path)
    page.get_by_role('button', name='Start 2 sessions').click()
    check('two Claude Office sessions appear in the sidebar', wait_for(lambda: c.session('office-job 1') and c.session('office-job 2'), 15))
    page.wait_for_selector('.pcards', state='detached')
    grp = page.locator('section.group[aria-label="Claude Office"]')
    check('... both listed under the Claude Office group', grp.locator('.row').count() == 2, str(grp.locator('.row').count()))
    s = c.session('office-job 1')
    check('... session cwd is the picked folder, backend tmux, origin dashboard', s['cwd'] == str(c.env.work / 'alpha') and s['backend'] == 'tmux' and s['origin'] == 'dashboard', str(s))

    for prof, chain, title in [('Claude Personal', ['work', 'beta'], 'personal-job'), ('Codex', ['work', 'gamma'], 'codex-job'),
                               ('Claude Telaeris', ['work', 'alpha'], 'telaeris-job'), ('Gemini', ['work', 'beta'], 'gemini-job')]:
        pick(prof, chain, 1, title)
        page.get_by_role('button', name='Start session').click()
        page.wait_for_selector('.pcards', state='detached')
        check(f'{title} started under {prof}', wait_for(lambda t=title: c.session(t), 15))
        grp = page.locator(f'section.group[aria-label="{prof}"]')
        check(f'... {title} is in the {prof} sidebar group', grp.locator('.row-title', has_text=title).count() == 1)
    # the dialog focuses the first created session; everything must reach idle once the banner printed
    for t in ('office-job 1', 'office-job 2', 'personal-job', 'codex-job', 'telaeris-job', 'gemini-job'):
        c.sessions[t] = c.sid(t)
    check('all six sessions reach idle after start', wait_for(lambda: all(c.status_of(t) == 'idle' for t in c.sessions), 25), str({t: c.status_of(t) for t in c.sessions}))
    c.shot('03-sessions-started')


@step
def terminal_io(c: Ctx) -> None:
    print('\n[3] terminal: banner, typing, output streaming')
    page = c.page
    # visit every session once so nothing is "unread" (keeps the title badge assertions exact)
    for t in c.sessions:
        c.select(t)
        check(f'{t}: terminal shows the fake agent banner', c.term_has(r'FakeAgent v1\.0 ready'), c.term_text()[-200:])
    c.select('office-job 1')
    c.type_term('echo hello-e2e')
    check('typing in xterm reaches the process and output streams back', c.term_has(r'(?m)^hello-e2e\s*$'), c.term_text())
    check('... the same line is in the session log', wait_for(lambda: re.search(r'(?m)^hello-e2e$', c.log_text('office-job 1')), 8))
    dims = page.evaluate('''() => { const r = document.querySelector('.term-wrap:not([style*="none"]) .xterm-screen').getBoundingClientRect(); return [r.width, r.height]; }''')
    check('terminal fills the pane (screen wider than 600px, taller than 250px)', dims[0] > 600 and dims[1] > 250, str(dims))
    pane = page.evaluate('''() => { const a = document.querySelector('.term-wrap:not([style*="none"]) .term-host').getBoundingClientRect(); const b = document.querySelector('.term-wrap:not([style*="none"]) .xterm-screen').getBoundingClientRect(); return [a.width - b.width, a.height - b.height]; }''')
    check('... leftover space below/right of the grid is less than one cell', pane[0] < 30 and pane[1] < 40, str(pane))
    tw = c.env.tmux('display-message', '-p', '-t', f'md-{c.sid("office-job 1")}', '#{window_width}x#{window_height}')
    cols_rows = page.evaluate('''() => { const r = document.querySelector('.term-wrap:not([style*="none"]) .xterm-rows'); return r.children.length; }''')
    check('... tmux window rows equal xterm rows', tw.stdout.strip().endswith(f'x{cols_rows}'), f'{tw.stdout.strip()} vs rows={cols_rows}')
    c.shot('04-terminal')


def status_cycle(c: Ctx, title: str, label: str, answer_key: str = '1') -> None:
    page = c.page
    c.select(title)
    check(f'[{label}] starts idle (green)', c.wait_row(title, 'idle', 10), str(c.row_status(title)))
    check(f'[{label}] page title has no badge while nothing needs you', page.title() == 'manydeck', page.title())
    c.type_term('work 3')
    check(f'[{label}] "work 3" -> yellow Working in sidebar', c.wait_row(title, 'working', 8))
    check(f'[{label}] ... header badge says Working', 'Working' in page.locator('.status-badge').inner_text())
    c.shot(f'05-working-{label}')
    check(f'[{label}] ... then back to idle (green) when it finishes', c.wait_row(title, 'idle', 25), str(c.row_status(title)))
    check(f'[{label}] ... terminal shows "Done."', c.term_has(r'(?m)^Done\.'))
    c.type_term('ask')
    check(f'[{label}] "ask" -> red Needs input', c.wait_row(title, 'needs_input', 10), str(c.row_status(title)))
    chip = page.locator('.att-chip.needs', has_text=title)
    check(f'[{label}] ... shows in the attention strip with a reason', chip.count() == 1 and len(chip.locator('.att-reason').inner_text().strip()) > 3, chip.inner_text() if chip.count() else 'no chip')
    print(f'        attention reason: {chip.locator(".att-reason").inner_text() if chip.count() else "?"}')
    check(f'[{label}] ... tab title is "(1) manydeck"', wait_for(lambda: page.title() == '(1) manydeck', 5), page.title())
    check(f'[{label}] ... session.statusReason is set', bool((c.session(title) or {}).get('statusReason')))
    c.shot(f'06-needs-input-{label}')
    c.type_term(answer_key, enter=False)
    check(f'[{label}] answering clears Needs input', wait_for(lambda: c.row_status(title) != 'needs_input', 8), str(c.row_status(title)))
    check(f'[{label}] ... attention chip gone and title back to "manydeck"', wait_for(lambda: page.locator('.att-chip.needs').count() == 0 and page.title() == 'manydeck', 8), page.title())
    check(f'[{label}] ... settles on idle', c.wait_row(title, 'idle', 20), str(c.row_status(title)))


@step
def status_hooks(c: Ctx) -> None:
    print('\n[4a] status transitions: Claude profile (hooks)')
    status_cycle(c, 'office-job 1', 'hooks')
    s = c.session('office-job 1')
    check('hook payload gave the session a toolSessionId and transcriptPath', bool(s.get('toolSessionId')) and bool(s.get('transcriptPath')), str(s))


@step
def status_heuristics(c: Ctx) -> None:
    print('\n[4b] status transitions: Codex profile (heuristics only)')
    s = c.session('codex-job')
    check('codex session has no hook data', not s.get('toolSessionId') and not s.get('transcriptPath'))
    status_cycle(c, 'codex-job', 'heuristics')


@step
def wrong_account(c: Ctx) -> None:
    print('\n[5] wrong-account protection')
    page = c.page
    prof = {p['name']: p for p in c.state()['profiles']}
    seen = []
    for title, pname in [('office-job 1', 'Claude Office'), ('personal-job', 'Claude Personal'), ('telaeris-job', 'Claude Telaeris'), ('codex-job', 'Codex')]:
        c.select(title)
        label = page.locator('.term-composer .to-profile').inner_text().strip()
        dot = page.locator('.term-composer .to-profile i').evaluate('e => getComputedStyle(e).backgroundColor')
        want = prof[pname]['color'].lstrip('#')
        rgb = tuple(int(want[i:i + 2], 16) for i in (0, 2, 4))
        check(f'composer names "{pname}" when {title} is focused', label == pname, label)
        check(f'... and uses its colour {prof[pname]["color"]}', dot == f'rgb({rgb[0]}, {rgb[1]}, {rgb[2]})', dot)
        border = page.locator('.term-composer .composer').evaluate('e => getComputedStyle(e).borderTopColor')
        check('... composer border is tinted with it', border.startswith('rgba(') or border.startswith('rgb('), border)
        hdr = page.locator('.sv-head .pchip').inner_text().strip()
        check('... header chip names the same profile', hdr == pname, hdr)
        seen.append(label)
        if title == 'personal-job':
            c.shot('07-composer-personal')
    check('switching sessions changed the composer profile each time', len(set(seen)) == 4, str(seen))


def _wait_log(c: Ctx, title: str, pattern: str, timeout: float = 10) -> bool:
    return bool(wait_for(lambda: re.search(pattern, c.log_text(title)), timeout))


@step
def broadcast_and_forward(c: Ctx) -> None:
    print('\n[6] broadcast + forward selection')
    page = c.page
    c.select('office-job 1')
    page.get_by_role('button', name='Open broadcast bar').click()
    page.wait_for_selector('section.bcast')
    page.locator('.tchip', has_text='office-job 1').click()
    page.locator('.tchip', has_text='office-job 2').click()
    page.locator('textarea[aria-label="Broadcast message"]').fill('echo bcast-ok')
    c.shot('08-broadcast')
    page.locator('textarea[aria-label="Broadcast message"]').press('Control+Enter')
    dlg = page.locator('.modal', has_text='Send to 2 sessions')
    check('broadcast to 2 asks for confirmation', dlg.count() == 1)
    li = dlg.locator('.confirm-list li').all_inner_texts()
    check('... confirm dialog names both targets', any('office-job 1' in x for x in li) and any('office-job 2' in x for x in li), str(li))
    c.shot('09-broadcast-confirm')
    dlg.get_by_role('button', name='Send to 2').click()
    check('both sessions received the broadcast', _wait_log(c, 'office-job 1', r'(?m)^bcast-ok$') and _wait_log(c, 'office-job 2', r'(?m)^bcast-ok$'))
    check('... other sessions did not', not re.search('bcast-ok', c.log_text('personal-job')))
    # --- forward selection
    c.select('office-job 2')
    check('office-job 2 terminal shows the broadcast output', c.term_has(r'(?m)^bcast-ok\s*$'))
    rows = page.locator('.term-wrap:visible .xterm-rows > div')
    idx = next(i for i, t in enumerate(rows.all_inner_texts()) if t.strip() == 'bcast-ok')
    box = rows.nth(idx).bounding_box()
    page.mouse.click(box['x'] + 10, box['y'] + box['height'] / 2, click_count=3)
    btn = page.get_by_role('button', name='Forward to…')
    check('selecting terminal text shows the Forward popover', wait_for(lambda: btn.count() == 1, 4))
    c.shot('10-forward-collapsed')
    btn.click()
    pop = page.locator('.fwd.open')
    pop.locator('textarea').wait_for()
    check('forward text equals the selected line', pop.locator('textarea').input_value().strip() == 'bcast-ok', pop.locator('textarea').input_value())
    send_now = pop.get_by_label('Send now (press Enter)')
    check('forward has a "Send now (press Enter)" checkbox, unchecked by default', send_now.count() == 1 and not send_now.is_checked())
    pop.locator('.fwd-item', has_text='personal-job').click()
    c.shot('11-forward-popover')
    pop.get_by_role('button', name=re.compile('^Send to 1')).click()
    c.select('personal-job')
    check('forwarded text arrives at the target prompt without Enter', c.term_has(r'(?m)^> bcast-ok\s*$'), c.term_text()[-300:])
    check('... and was NOT submitted (no "Unknown command" yet)', 'Unknown command: bcast-ok' not in c.term_text())
    c.type_term('', enter=True)  # clear: press Enter would submit; instead wipe line with ctrl-u style backspaces
    # forward again with Send now ticked
    c.select('office-job 2')
    box = page.locator('.term-wrap:visible .xterm-rows > div').nth(idx).bounding_box()
    page.mouse.click(box['x'] + 10, box['y'] + box['height'] / 2, click_count=3)
    page.get_by_role('button', name='Forward to…').click()
    pop = page.locator('.fwd.open')
    pop.get_by_label('Send now (press Enter)').check()
    pop.locator('.fwd-item', has_text='gemini-job').click()
    pop.get_by_role('button', name=re.compile('^Send to 1')).click()
    check('forward with "Send now" submits it in the target', _wait_log(c, 'gemini-job', r'Unknown command: bcast-ok', 10))


@step
def templates_and_broadcast(c: Ctx) -> None:
    print('\n[7] templates CRUD + use in broadcast')
    page = c.page
    page.get_by_role('button', name='Settings').click()
    page.wait_for_selector('.modal')
    page.get_by_role('tab', name=re.compile('Templates')).click()
    # create two
    for name, text in [('Say hi', 'echo from-template'), ('Scratch', 'echo scratch')]:
        page.get_by_role('button', name='New template').click()
        page.locator('.newprof input').fill(name)
        page.locator('.newprof textarea').fill(text)
        page.get_by_role('button', name='Save', exact=True).click()
        page.locator('.prow', has_text=name).wait_for()
    check('templates created (listed in settings)', page.locator('.prow').count() == 2)
    page.get_by_role('button', name='Edit Say hi').click()
    page.locator('.newprof textarea').fill('echo from-template-v2')
    page.get_by_role('button', name='Save', exact=True).click()
    check('template edited', wait_for(lambda: any(t['text'] == 'echo from-template-v2' for t in c.state()['templates']), 5))
    page.get_by_role('button', name='Delete Scratch').click()
    check('template deleted', wait_for(lambda: len(c.state()['templates']) == 1 and page.locator('.prow').count() == 1, 5))
    c.shot('12-templates')
    page.keyboard.press('Escape')
    page.wait_for_selector('.modal', state='detached')
    # use in broadcast
    c.select('office-job 1')
    page.get_by_role('button', name='Clear', exact=True).click()
    page.locator('.tchip', has_text='telaeris-job').click()
    page.locator('select[aria-label="Insert template"]').select_option(label='Say hi')
    check('template text inserted into the broadcast box', page.locator('textarea[aria-label="Broadcast message"]').input_value() == 'echo from-template-v2')
    page.locator('textarea[aria-label="Broadcast message"]').press('Control+Enter')
    check('single-target broadcast needs no confirm and arrives', _wait_log(c, 'telaeris-job', r'(?m)^from-template-v2$', 10))
    page.get_by_role('button', name='Close broadcast bar').click()
    check('toasts auto-dismiss', wait_for(lambda: page.locator('.toast').count() == 0, 9), str(page.locator('.toast').all_inner_texts()))


@step
def search_rename_kill_chat(c: Ctx) -> None:
    print('\n[8] search -> Log tab at the right line, rename, kill/ended, chat tab')
    page = c.page
    c.select('office-job 1')
    page.keyboard.press('Control+Shift+F')
    page.wait_for_selector('input[aria-label="Search logs"]')
    page.locator('input[aria-label="Search logs"]').fill('bcast-ok')
    page.locator('.sr-group').first.wait_for(timeout=8000)
    hits = c.api('GET', '/api/search?q=bcast-ok')[1]
    check('search API finds the broadcast line in two sessions', len({h['sessionId'] for h in hits}) >= 2, str(hits))
    grp = page.locator('.sr-group', has_text='office-job 2')
    hit_btn = grp.locator('.sr-hit').first
    shown_ln = int(hit_btn.locator('.ln').inner_text())
    c.shot('13-search')
    hit_btn.click()
    page.locator('.log-line.hit').wait_for(timeout=8000)
    check('jump switches to the Log tab of that session', page.locator('.tab.active').inner_text() == 'Log' and page.locator('.sv-title').inner_text() == 'office-job 2')
    got_ln = int(page.locator('.log-line.hit .ln').inner_text())
    got_tx = page.locator('.log-line.hit .lt').inner_text()
    sid = c.sid('office-job 2')
    lg = c.api('GET', f'/api/sessions/{sid}/log?tail=0')[1]
    check('log API returns {lines,startLine}', isinstance(lg, dict) and 'startLine' in lg and lg['startLine'] == 1, str({k: (v if k != 'lines' else len(v)) for k, v in lg.items()}))
    check('highlighted line number equals the search hit line', got_ln == shown_ln, f'{got_ln} vs {shown_ln}')
    check('... and lines[line-startLine] of the log API really is that text', lg['lines'][got_ln - lg['startLine']].strip() == got_tx.strip() and 'bcast-ok' in got_tx, got_tx)
    tail = c.api('GET', f'/api/sessions/{sid}/log?tail=3')[1]
    check('tail=3 reports startLine of the first returned line', len(tail['lines']) == 3 and tail['startLine'] == len(lg['lines']) - 2, str(tail))
    c.shot('14-search-jump-log')
    # chat tab
    c.select('office-job 1')
    page.get_by_role('tab', name='Chat').click()
    page.locator('.bubble.user').first.wait_for(timeout=8000)
    users = page.locator('.bubble.user').all_inner_texts()
    assts = page.locator('.bubble.assistant').all_inner_texts()
    check('chat renders user messages', any('echo hello-e2e' in u for u in users), str(users))
    check('chat renders assistant messages', any('hello-e2e' in a for a in assts) and any('Done.' in a for a in assts), str(assts))
    c.shot('15-chat')
    c.select('codex-job')
    check('... codex session has no Chat tab', page.get_by_role('tab', name='Chat').count() == 0)
    # chat is live: a new message shows up
    c.select('office-job 1')
    page.get_by_role('tab', name='Chat').click()
    page.locator('.composer textarea').fill('echo live-chat-msg')
    page.locator('.composer textarea').press('Enter')
    check('chat updates live with a new exchange', wait_for(lambda: any('live-chat-msg' in a for a in page.locator('.bubble.assistant').all_inner_texts()), 10))
    page.get_by_role('tab', name='Terminal').click()
    # rename (header)
    c.select('gemini-job')
    page.locator('.sv-title').dblclick()
    page.locator('.sv-head input.title-input').fill('gemini-renamed')
    page.locator('.sv-head input.title-input').press('Enter')
    check('rename via header updates sidebar and server', wait_for(lambda: c.session('gemini-renamed') and page.locator('.sb-list .row-title', has_text='gemini-renamed').count() == 1, 6))
    check('... and the tmux session metadata', wait_for(lambda: c.env.tmux('show-options', '-t', f'md-{c.sessions["gemini-job"]}', '-v', '@md_title').stdout.strip() == 'gemini-renamed', 5))
    c.sessions['gemini-renamed'] = c.sessions.pop('gemini-job')
    # kill
    c.select('gemini-renamed')
    page.get_by_role('button', name='Kill session').click()
    page.locator('.modal').get_by_role('button', name='Kill', exact=True).click()
    check('kill ends the session', wait_for(lambda: c.status_of('gemini-renamed') == 'ended', 8))
    check('... the tmux session is gone', wait_for(lambda: f'md-{c.sessions["gemini-renamed"]}' not in c.env.tmux_sessions(), 5))
    page.get_by_role('button', name=re.compile('^Ended')).click()
    check('ended session appears under Ended', page.locator('section.ended-group .row-title', has_text='gemini-renamed').count() == 1)
    check('... with a reason in state', (c.session('gemini-renamed') or {}).get('statusReason') == 'Killed')
    c.shot('16-ended')
    # ended session replay (log tail) opens without error
    c.row('gemini-renamed').locator('.row-main').click()
    check('ended session opens and shows its history', c.term_has(r'FakeAgent v1\.0 ready', 8))


@step
def persistence(c: Ctx) -> None:
    print('\n[9] persistence: stop server, sessions keep running, new port, re-adopt')
    live_before = {t: i for t, i in c.sessions.items() if t != 'gemini-renamed'}
    c.ignore_errors = True
    stopped = c.server.stop()
    check('server stops on SIGTERM', stopped)
    sess = c.env.tmux_sessions()
    check('tmux sessions keep running while the server is down', all(f'md-{i}' in sess for i in live_before.values()), str(sess))
    check('no node-pty tmux attach clients left behind after the server exited', wait_for(lambda: not c.env.attach_clients(), 5), str(c.env.attach_clients()))
    check('server.json removed on graceful stop', not (c.env.md / 'server.json').exists())
    # type something while the server is down (hook + pipe-pane keep working)
    c.env.tmux('send-keys', '-t', f'md-{live_before["personal-job"]}', 'echo while-down', 'Enter')
    time.sleep(0.5)
    c.server = c.env.start_server()
    c.open_page(c.server.url)
    c.ignore_errors = False
    st = c.state()
    ids = {s['id']: s for s in st['sessions']}
    check('all live sessions re-adopted with the same ids', all(i in ids and ids[i]['status'] != 'ended' for i in live_before.values()), str({i: ids.get(i, {}).get('status') for i in live_before.values()}))
    check('... the killed session is still listed as ended', ids[c.sessions['gemini-renamed']]['status'] == 'ended')
    check('... titles and profiles survived', ids[live_before['office-job 1']]['title'] == 'office-job 1' and ids[live_before['personal-job']]['profileId'] == 'claude-personal')
    check('... output typed while the server was down is in the log', wait_for(lambda: re.search(r'(?m)^while-down$', c.log_text('personal-job')), 8))
    c.select('office-job 1')
    check('terminal replay shows earlier output', c.term_has(r'hello-e2e', 8), c.term_text()[-200:])
    txt = c.term_text()
    check('replay is not duplicated (one banner, one hello-e2e output line)', len(re.findall(r'FakeAgent v1\.0 ready', txt)) == 1 and len(re.findall(r'(?m)^hello-e2e\s*$', txt)) == 1, txt)
    c.shot('17-after-restart')
    c.type_term('echo after-restart')
    check('re-adopted session is still interactive', c.term_has(r'(?m)^after-restart\s*$', 8))
    ssid = c.sid('office-job 1')
    check('hooks still flow to the new server (session returns to idle, toolSessionId kept)', c.wait_row('office-job 1', 'idle', 10) and bool(c.session('office-job 1').get('toolSessionId')))
    c.type_term('work 2')
    check('... and status tracking works after re-adoption (hook-driven working)', c.wait_row('office-job 1', 'working', 8))
    check('... back to idle', c.wait_row('office-job 1', 'idle', 15))
    c.select('codex-job')
    c.type_term('echo codex-after')
    check('heuristic session also still interactive after restart', c.term_has(r'(?m)^codex-after\s*$', 8))
    check('no duplicate adoption (one tmux attach client per tracked session at most)', len(c.env.attach_clients()) <= len(live_before) + 1, str(c.env.attach_clients()))
    # chat after restart
    c.select('office-job 1')
    c.page.get_by_role('tab', name='Chat').click()
    check('chat tab still renders history after restart', wait_for(lambda: any('hello-e2e' in a for a in c.page.locator('.bubble.assistant').all_inner_texts()), 8))
    c.page.get_by_role('tab', name='Terminal').click()
    _ = ssid


@step
def run_from_terminal(c: Ctx) -> None:
    print('\n[10] `manydeck run claude-office` inside a real pty')
    folder = c.env.work / 'terminal-dir'
    folder.mkdir(exist_ok=True)
    before = {s['id'] for s in c.state()['sessions']}
    pt = PtyProc(['node', str(ROOT / 'dist/server/cli.js'), 'run', 'claude-office'], c.env.env(), folder)
    try:
        check('manydeck run attaches this terminal (fake agent banner visible)', pt.wait_for(r'FakeAgent v1\.0 ready', 20), pt.text()[-300:])
        new = wait_for(lambda: [s for s in c.state()['sessions'] if s['id'] not in before and s['cwd'] == str(folder)], 15)
        check('session appears in the dashboard', bool(new))
        s = new[0] if new else {}
        check('... origin is "terminal", profile claude-office, backend tmux', s.get('origin') == 'terminal' and s.get('profileId') == 'claude-office' and s.get('backend') == 'tmux', str(s))
        title = s.get('title', '')
        check('... title defaults to the folder name', title == 'terminal-dir', title)
        c.sessions[title] = s['id']
        c.page.wait_for_selector(f'.sb-list .row-title:text-is("{title}")')
        c.select(title)
        check('... dashboard shows the "from terminal" tag', c.page.locator('.sv-head .tag', has_text='from terminal').count() == 1)
        check('... dashboard terminal shows the same banner', c.term_has(r'FakeAgent v1\.0 ready', 8))
        c.shot('18-from-terminal')
        c.type_term('echo typed-in-dashboard')
        check('typing in the dashboard shows up in the user\'s terminal', pt.wait_for(r'(?m)^typed-in-dashboard\s*$', 10), pt.text()[-300:])
        pt.send('echo typed-in-terminal\r')
        # (tmux draws a `│` edge when the user's own terminal is smaller than the dashboard terminal; tolerate it)
        check('typing in the terminal shows up in the dashboard', c.term_has(r'(?m)^typed-in-terminal\s*│?\s*$', 10))
        check('... and in the session log', wait_for(lambda: re.search(r'(?m)^typed-in-terminal$', c.log_text(title)), 8))
        check('status via hooks works for the terminal-origin session (work -> Working)', (pt.send('work 2\r') or True) and c.wait_row(title, 'working', 8))
        check('... and idle again', c.wait_row(title, 'idle', 15))
        pt.send('exit\r')
        check('exiting the agent ends the session in the dashboard', wait_for(lambda: c.status_of(title) == 'ended', 10), str(c.status_of(title)))
        check('... and `manydeck run` itself exits', wait_for(lambda: not pt.alive(), 10))
    finally:
        pt.close()


@step
def shell_wrap(c: Ctx) -> None:
    print('\n[11] shell wrap: install via the UI, run alias in a real interactive bash, uninstall')
    page = c.page
    snapshots = {n: (c.env.home / n).read_bytes() for n in c.env.rc_original}
    before_files = sorted(p.name for p in c.env.home.iterdir())
    page.get_by_role('button', name='Settings').click()
    page.wait_for_selector('.modal')
    page.get_by_role('tab', name=re.compile('Shell')).click()
    page.get_by_role('button', name='Install', exact=True).click()
    check('install reports shellWrapInstalled in state', wait_for(lambda: c.state()['settings']['shellWrapInstalled'], 6))
    c.shot('19-shell-wrap')
    page.keyboard.press('Escape')
    rc = (c.env.home / '.bashrc').read_text()
    z = (c.env.home / '.zshrc').read_text()
    check('marked block appended to .bashrc and .zshrc', '# >>> manydeck >>>' in rc and '# <<< manydeck <<<' in rc and '# >>> manydeck >>>' in z)
    check('... original content preserved before the block', rc.startswith(c.env.rc_original['.bashrc'].rstrip('\n')) and z.startswith(c.env.rc_original['.zshrc']))
    def home_files() -> list[str]:
        return sorted(p.name for p in c.env.home.iterdir() if '.manydeck-backup-' not in p.name)

    check('shell-init.sh written into the manydeck home, not the user home', (c.env.md / 'shell-init.sh').exists() and home_files() == before_files, str(home_files()))
    check('rc backups (.manydeck-backup-<ts>) were made before editing', len(list(c.env.home.glob('.bashrc.manydeck-backup-*'))) == 1 and len(list(c.env.home.glob('.zshrc.manydeck-backup-*'))) == 1)
    check('... and a backup is byte-identical to the original rc', next(c.env.home.glob('.bashrc.manydeck-backup-*')).read_bytes() == snapshots['.bashrc'])
    folder = c.env.work / 'wrapdir'
    folder.mkdir(exist_ok=True)
    before = {s['id'] for s in c.state()['sessions']}
    pt = PtyProc(['bash', '-i'], c.env.env(HISTFILE='/dev/null'), folder)
    try:
        time.sleep(0.8)
        pt.send('type claude-office | head -3\r')
        check('in a real interactive bash, claude-office is now the wrapper function', pt.wait_for(r'claude-office is a function', 8), pt.text()[-300:])
        pt.send('claude-office\r')
        check('typing the alias launches the agent through manydeck (banner)', pt.wait_for(r'FakeAgent v1\.0 ready', 20), pt.text()[-300:])
        new = wait_for(lambda: [s for s in c.state()['sessions'] if s['id'] not in before], 15)
        check('... the session appears in the dashboard with origin terminal', bool(new) and new[0]['origin'] == 'terminal' and new[0]['profileId'] == 'claude-office' and new[0]['cwd'] == str(folder), str(new))
        if new:
            t = new[0]['title']
            c.sessions[t] = new[0]['id']
            check('... and carries the profile env (CLAUDE_CONFIG_DIR of .claude-office: transcript path is in that dir)',
                  wait_for(lambda: '.claude-office' in (c.session(t) or {}).get('transcriptPath', ''), 10), str(c.session(t)))
        pt.send('echo in-wrapped\r')
        check('... still interactive', pt.wait_for(r'(?m)^in-wrapped\s*$', 8))
        pt.send('exit\r')
        check('... exiting the agent returns to the shell prompt', pt.wait_for(r'\[exited\]', 10), pt.text()[-200:])
        time.sleep(0.5)
        pt.send('echo back-in-bash\r')
        check('... and the shell is usable again', pt.wait_for(r'(?m)^back-in-bash\s*$', 10))
        pt.send('echo piped | claude-telaeris --version 2>&1 | head -2\r')
        time.sleep(1.0)
        pt.send('exit\r')
    finally:
        pt.close()
    # uninstall
    page.get_by_role('button', name='Settings').click()
    page.get_by_role('tab', name=re.compile('Shell')).click()
    page.get_by_role('button', name='Uninstall').click()
    check('uninstall clears shellWrapInstalled', wait_for(lambda: not c.state()['settings']['shellWrapInstalled'], 6))
    page.keyboard.press('Escape')
    now = {n: (c.env.home / n).read_bytes() for n in c.env.rc_original}
    check('uninstall restores rc files byte-identical', now == snapshots, str({n: (len(now[n]), len(snapshots[n])) for n in now}))
    check('... and removes shell-init.sh', not (c.env.md / 'shell-init.sh').exists())
    check('... and left no other new files in the fake home (besides the backups)', home_files() == before_files, str(home_files()))


@step
def secrets(c: Ctx) -> None:
    print('\n[12] secrets: inline env values are masked, never persisted')
    env = c.env
    (env.home / '.zshrc').write_text((env.home / '.zshrc').read_text() + "alias claude-keyed='ANTHROPIC_API_KEY=sk-ant-SECRET123 CLAUDE_CONFIG_DIR=$HOME/.claude-personal claude'\n")
    st, prof = c.api('POST', '/api/profiles/rescan')
    k = next((p for p in prof if p['id'] == 'claude-keyed'), None)
    check('rescan finds the alias with an inline API key', bool(k), str([p['id'] for p in prof]))
    if not k:
        return
    check('API key value is masked in REST (rescan)', k['env'].get('ANTHROPIC_API_KEY') == '••••', str(k['env']))
    state_txt = json.dumps(c.state())
    check('... and absent from AppState JSON', 'SECRET123' not in state_txt)
    c.page.reload()
    c.page.wait_for_selector('.app')
    html = c.page.evaluate('() => document.body.innerText')
    check('... and from the rendered page', 'SECRET123' not in html)
    c.api('PATCH', '/api/profiles/claude-keyed', data={'name': 'Keyed Account', 'color': '#123456'}, headers={'content-type': 'application/json'})
    time.sleep(0.6)
    cfg = (env.md / 'config.json').read_text()
    check('config.json contains no secret after a profile edit', 'SECRET123' not in cfg and 'ANTHROPIC_API_KEY' not in cfg, cfg[:500])
    check('... but keeps the override (name/colour)', 'Keyed Account' in cfg and '#123456' in cfg)
    # PATCH leaving the mask keeps the real value; the session gets the real key
    st, p = c.api('PATCH', '/api/profiles/claude-keyed', data={'env': {'ANTHROPIC_API_KEY': '••••', 'EXTRA': '1', 'CLAUDE_CONFIG_DIR': k['env']['CLAUDE_CONFIG_DIR']}}, headers={'content-type': 'application/json'})
    check('PATCH with masked value succeeds and stays masked', st == 200 and p['env']['ANTHROPIC_API_KEY'] == '••••' and p['env']['EXTRA'] == '1', str(p))
    time.sleep(0.6)
    cfg = (env.md / 'config.json').read_text()
    check('... only the user diff (EXTRA) is persisted', '"EXTRA"' in cfg and 'SECRET123' not in cfg, cfg[:600])
    st, made = c.api('POST', '/api/sessions', data={'profileId': 'claude-keyed', 'cwd': str(env.work / 'beta'), 'title': 'keyed'}, headers={'content-type': 'application/json'})
    ok = False
    if st == 201:
        sid = made[0]['id']
        wait_for(lambda: c.api('GET', f'/api/sessions/{sid}/log')[1]['lines'], 10)
        envs = env.tmux('show-environment', '-t', f'md-{sid}')
        ok = 'ANTHROPIC_API_KEY=sk-ant-SECRET123' in envs.stdout or 'SECRET123' in (env.tmux('show-environment', '-g').stdout)
        pidtxt = env.tmux('list-panes', '-t', f'md-{sid}', '-F', '#{pane_pid}').stdout.strip()
        try:
            ok = ok or 'SECRET123' in Path(f'/proc/{pidtxt}/environ').read_bytes().decode(errors='ignore')
        except OSError:
            pass
        c.api('DELETE', f'/api/sessions/{sid}?forget=1')
    check('a session of that profile is launched with the REAL key in its environment', ok)
    # restart: discovered values recomputed (not read from config)
    c.api('DELETE', '/api/profiles/claude-keyed')
    time.sleep(0.5)
    cfg = (env.md / 'config.json').read_text()
    check('config.json still has no secret after hiding the profile', 'SECRET123' not in cfg)


@step
def pty_backend(c: Ctx) -> None:
    print('\n[13] pty backend smoke (MANYDECK_BACKEND=pty, separate home)')
    from playwright.sync_api import APIRequestContext  # noqa: F401
    env2 = Env(tag='pty')
    env2.build()
    try:
        srv = env2.start_server(MANYDECK_BACKEND='pty')
        ctx = c.browser.new_context()
        base = srv.base
        hdr = {'authorization': f'Bearer {srv.token}', 'content-type': 'application/json'}
        r = ctx.request.fetch(base + '/api/state', headers=hdr)
        st = r.json()
        check('pty server: tmux not used', st['tmuxAvailable'] is True and env2.tmux_sessions() == [], str(env2.tmux_sessions()))
        r = ctx.request.fetch(base + '/api/sessions', method='POST', headers=hdr, data=json.dumps({'profileId': 'codex', 'cwd': str(env2.work / 'alpha'), 'title': 'ptysmoke'}))
        sess = r.json()[0]
        sid = sess['id']
        check('pty: session launched with backend pty', sess['backend'] == 'pty', str(sess))
        get = lambda: ctx.request.fetch(base + f'/api/sessions/{sid}/log?tail=0', headers=hdr).json()['lines']  # noqa: E731
        check('pty: fake agent banner in log', bool(wait_for(lambda: any('FakeAgent v1.0 ready' in l for l in get()), 10)))
        ctx.request.fetch(base + f'/api/sessions/{sid}/input', method='POST', headers=hdr, data=json.dumps({'text': 'echo pty-works'}))
        check('pty: typing (input API) reaches the process', bool(wait_for(lambda: any(l.strip() == 'pty-works' for l in get()), 10)))
        ctx.request.fetch(base + f'/api/sessions/{sid}/input', method='POST', headers=hdr, data=json.dumps({'text': 'work 3'}))
        stat = lambda: next(s for s in ctx.request.fetch(base + '/api/state', headers=hdr).json()['sessions'] if s['id'] == sid)['status']  # noqa: E731
        check('pty: status goes working', bool(wait_for(lambda: stat() == 'working', 8, 0.1)))
        check('pty: ... then idle', bool(wait_for(lambda: stat() == 'idle', 20)))
        ctx.request.fetch(base + f'/api/sessions/{sid}/input', method='POST', headers=hdr, data=json.dumps({'text': 'ask'}))
        check('pty: ask -> needs_input (heuristics)', bool(wait_for(lambda: stat() == 'needs_input', 10, 0.1)))
        check('pty: a fake agent process is running', len(env2.agent_procs()) >= 1)
        ctx.request.fetch(base + f'/api/sessions/{sid}', method='DELETE', headers=hdr)
        check('pty: kill -> ended', bool(wait_for(lambda: stat() == 'ended', 8)))
        check('pty: process is gone after kill', bool(wait_for(lambda: len(env2.agent_procs()) == 0, 8)), str(env2.agent_procs()))
        # pty children die with the server
        ctx.request.fetch(base + '/api/sessions', method='POST', headers=hdr, data=json.dumps({'profileId': 'codex', 'cwd': str(env2.work / 'alpha'), 'title': 'dies-with-server', 'count': 2}))
        wait_for(lambda: len(env2.agent_procs()) == 2, 8)
        ctx.close()
        srv.stop()
        check('pty: children terminate with the server', bool(wait_for(lambda: len(env2.agent_procs()) == 0, 8)), str(env2.agent_procs()))
    finally:
        env2.cleanup()


@step
def idle_cpu_20(c: Ctx) -> None:
    print('\n[14] robustness: 20 sessions, idle CPU, no leaks, no orphans after SIGKILL')
    srv = c.server
    page = c.page
    c.select('office-job 1')
    base_attach = len(c.env.attach_clients())
    t0 = time.time()
    st, made = c.api('POST', '/api/sessions', data={'profileId': 'codex', 'cwd': str(c.env.work / 'gamma'), 'title': 'bulk', 'count': 20}, headers={'content-type': 'application/json'})
    check('creating 20 sessions at once succeeds', st == 201 and len(made) == 20, str(st))
    check('... within a few seconds', time.time() - t0 < 25, f'{time.time() - t0:.1f}s')
    ids = [s['id'] for s in made]
    wait_for(lambda: sum(1 for s in c.state()['sessions'] if s['id'] in ids and s['status'] == 'idle') == 20, 40)
    check('... all 20 settle to idle', sum(1 for s in c.state()['sessions'] if s['id'] in ids and s['status'] == 'idle') == 20,
          str([s['status'] for s in c.state()['sessions'] if s['id'] in ids]))
    page.wait_for_timeout(1500)
    c0, w0, t0c = srv.cpu_seconds(), time.time(), c.env.tmux_cpu_seconds()
    page.wait_for_timeout(10000)
    cpu = (srv.cpu_seconds() - c0) / (time.time() - w0) * 100
    tcpu = (c.env.tmux_cpu_seconds() - t0c) / (time.time() - w0) * 100
    check(f'... and so is tmux (server + attach clients) ({tcpu:.1f}%)', tcpu < 12, f'{tcpu:.1f}%')
    check(f'idle server CPU with ~28 live sessions and a browser attached is low ({cpu:.1f}%)', cpu < 12, f'{cpu:.1f}%')
    print(f'      server rss = {srv.rss_mb():.0f} MB, attach clients = {len(c.env.attach_clients())}')
    check('attach clients are bounded by tracked sessions (no per-poll leaks)', len(c.env.attach_clients()) <= len(c.state()['sessions']) + 2, str(len(c.env.attach_clients())))
    c.shot('20-twenty-sessions')
    # churn: open/close the page a few times; attach count must not grow
    n1 = len(c.env.attach_clients())
    for _ in range(3):
        c.open_page(srv.url)
        c.select('office-job 1')
    check('re-opening the dashboard does not leak tmux attach clients', len(c.env.attach_clients()) <= n1, f'{n1} -> {len(c.env.attach_clients())}')
    # kill the 20
    for i in ids:
        c.api('DELETE', f'/api/sessions/{i}?forget=1')
    check('killing sessions removes their tmux sessions', wait_for(lambda: not any(f'md-{i}' in c.env.tmux_sessions() for i in ids), 15))
    check('... and their attach clients', wait_for(lambda: len(c.env.attach_clients()) <= base_attach + 1, 10), str(len(c.env.attach_clients())))
    # SIGKILL the server: no orphan attach clients
    c.ignore_errors = True
    srv.stop(signal.SIGKILL)
    check('after SIGKILL no node-pty tmux attach client survives', wait_for(lambda: not c.env.attach_clients(), 8), str(c.env.attach_clients()))
    check('... sessions themselves keep running', len(c.env.tmux_sessions()) >= 4)
    c.server = c.env.start_server()
    c.open_page(c.server.url)
    c.ignore_errors = False
    check('server restarts after a SIGKILL (stale server.json) and re-adopts', bool(wait_for(lambda: c.session('office-job 1') and c.session('office-job 1')['status'] != 'ended', 10)))


@step
def browser_clean(c: Ctx) -> None:
    print('\n[15] browser hygiene')
    check('the web UI connects its WebSocket with the cookie only (no ?token= in the /ws URL)', bool(c.ws_urls) and all('token' not in u and u.endswith('/ws') for u in c.ws_urls), str(c.ws_urls[:3]))
    check('no console errors during the run', not c.console_errors, '\n'.join(c.console_errors[:8]))
    check('no failed/4xx/5xx requests during the run', not c.failed_requests, '\n'.join(c.failed_requests[:8]))
    cfg = (c.env.md / 'config.json').read_text()
    check('config.json (profiles) never contains discovered env/commands', '"command"' not in cfg or '"source": "manual"' in cfg)
    final_title = c.page.title()
    check('final tab title sane', final_title in ('manydeck',) or final_title.startswith('('), final_title)


# =====================================================================================================
def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--upto', help='stop after the named step (debugging)')
    ap.add_argument('--keep', action='store_true', help='keep the temp world')
    ap.add_argument('--headed', action='store_true')
    args = ap.parse_args()
    SHOTS.mkdir(parents=True, exist_ok=True)
    for old in SHOTS.glob('FAIL-*.png'):
        old.unlink()
    env = Env()
    env.build()
    c = Ctx(env, args)
    CURRENT[0] = c
    print(f'e2e world: {env.root}  tmux socket: {env.sock}')
    rc = 1
    with sync_playwright() as pw:
        c.pw = pw
        c.browser = pw.chromium.launch(headless=not args.headed, args=CHROMIUM_ARGS)
        try:
            c.server = env.start_server()
            c.open_page(c.server.url)
            for fn in STEPS:
                try:
                    fn(c)
                except Exception as e:  # noqa: BLE001
                    check(f'step {fn.__name__} completed without exception', False, f'{type(e).__name__}: {e}')
                    traceback.print_exc()
                    try:
                        c.shot(f'FAIL-{fn.__name__}')
                    except Exception:  # noqa: BLE001
                        pass
                if args.upto and fn.__name__ == args.upto:
                    break
        finally:
            try:
                c.browser.close()
            except Exception:  # noqa: BLE001
                pass
            if c.server:
                c.server.stop()
            leftovers = env.attach_clients()
            env.cleanup()
            if not args.keep:
                import shutil
                shutil.rmtree(env.root, ignore_errors=True)
    failed = [r for r in RESULTS if not r[1]]
    print('\n' + '=' * 78)
    print(f'SUMMARY: {len(RESULTS) - len(failed)} passed, {len(failed)} failed, {len(RESULTS)} assertions')
    for name, ok, detail in failed:
        print(f'  FAIL  {name}  [{detail[:300]}]')
    if leftovers:
        print('  (attach clients still alive at shutdown:', leftovers, ')')
    rc = 0 if not failed else 1
    print('RESULT:', 'OK' if rc == 0 else 'FAILED')
    return rc


if __name__ == '__main__':
    sys.exit(main())
