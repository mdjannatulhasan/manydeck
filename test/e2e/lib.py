"""Helpers for the manydeck end-to-end test (see e2e.py)."""
from __future__ import annotations

import fcntl
import json
import os
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import termios
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FAKE_AGENT = ROOT / 'test' / 'fixtures' / 'fake-agent.mjs'
ANSI = re.compile(r'\x1b\[[0-9;?<>=!]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78MDE]')


def strip_ansi(s: str) -> str:
    return ANSI.sub('', s).replace('\r', '')


def free_port() -> int:
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    p = s.getsockname()[1]
    s.close()
    return p


def wait_for(fn, timeout: float = 10.0, interval: float = 0.15):
    """Poll fn() until it returns a truthy value; returns that value or None on timeout."""
    end = time.time() + timeout
    last = None
    while time.time() < end:
        try:
            last = fn()
        except Exception:  # noqa: BLE001 - polling helper
            last = None
        if last:
            return last
        time.sleep(interval)
    return None


class Env:
    """A throw-away world: fake HOME with three Claude aliases, fake claude/codex/gemini on PATH, own tmux socket."""

    def __init__(self, root: Path | None = None, tag: str = 'e2e') -> None:
        self.root = Path(root) if root else Path(tempfile.mkdtemp(prefix=f'md-{tag}-'))
        self.home = self.root / 'home'
        self.md = self.root / 'mdhome'
        self.bin = self.root / 'bin'
        self.nodebin = self.root / 'nodebin'
        self.work = self.home / 'work'
        self.sock = f'mde2e{os.getpid()}{tag}'
        self.procs: list[subprocess.Popen] = []

    # ---- world -------------------------------------------------------------------------------------
    def build(self) -> None:
        for d in (self.home, self.md, self.bin, self.nodebin, self.work / 'alpha', self.work / 'beta', self.work / 'gamma'):
            d.mkdir(parents=True, exist_ok=True)
        node = shutil.which('node')
        assert node, 'node not found'
        link = self.nodebin / 'node'
        if not link.exists():
            link.symlink_to(node)
        for n in ('personal', 'office', 'studio'):
            d = self.home / f'.claude-{n}'
            (d / 'projects').mkdir(parents=True, exist_ok=True)
            (d / 'settings.json').write_text(json.dumps({'theme': 'dark', 'model': 'fake-opus', 'permissions': {'allow': ['Bash(ls:*)']}}, indent=2) + '\n')
        agent = str(FAKE_AGENT)
        (self.bin / 'claude').write_text(f'#!/bin/sh\nexport FAKE_AGENT_SETTINGS_HOOKS=1 FAKE_AGENT_JSONL=1\nexec node "{agent}" "$@"\n')
        for t in ('codex', 'gemini'):
            (self.bin / t).write_text(f'#!/bin/sh\nexec node "{agent}" "$@"\n')
        (self.bin / 'manydeck').write_text(f'#!/bin/sh\nexec node "{ROOT}/dist/server/cli.js" "$@"\n')
        for f in self.bin.iterdir():
            f.chmod(0o755)
        self.rc_original = {
            '.zshrc': "# my zsh config\nexport EDITOR=vim\nalias claude-personal='CLAUDE_CONFIG_DIR=$HOME/.claude-personal claude'\nalias ll='ls -la'\n",
            '.bashrc': "# my bash config\nexport PS1='$ '\nalias claude-office=\"CLAUDE_CONFIG_DIR=\\\"$HOME/.claude-office\\\" claude\"\n"
                       "claude-studio() {\n  CLAUDE_CONFIG_DIR=\"$HOME/.claude-studio\" command claude \"$@\"\n}\nalias gs='git status'",  # no trailing newline on purpose
        }
        for name, text in self.rc_original.items():
            (self.home / name).write_text(text)
        # the alias wrap now installs itself at first start; this run installs it through the UI (step 11) instead
        cfg = self.md / 'config.json'
        if not cfg.exists():
            cfg.write_text(json.dumps({'settings': {'autoInstallShellWrap': False}}))

    def env(self, **extra: str) -> dict[str, str]:
        e = {
            'PATH': f'{self.bin}:{self.nodebin}:/usr/bin:/bin',
            'HOME': str(self.home),
            'MANYDECK_HOME': str(self.md),
            'MANYDECK_FAKE_HOME': str(self.home),
            'MANYDECK_TMUX_SOCKET': self.sock,
            'TERM': 'xterm-256color',
            'LANG': 'C.UTF-8',
            'SHELL': '/bin/bash',
        }
        e.update(extra)
        return e

    # ---- server ------------------------------------------------------------------------------------
    def start_server(self, port: int | None = None, **extra: str) -> 'Server':
        port = port or free_port()
        log = open(self.root / f'server-{port}.log', 'w')
        p = subprocess.Popen(['node', str(ROOT / 'dist/server/cli.js'), 'start', '--no-open', '--port', str(port)],
                             cwd=ROOT, env=self.env(**extra), stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        self.procs.append(p)
        url = wait_for(lambda: (m := re.search(r'running at (http://\S+)', (self.root / f'server-{port}.log').read_text())) and m.group(1), 20)
        if not url:
            raise RuntimeError('server did not start:\n' + (self.root / f'server-{port}.log').read_text())
        token = url.split('token=')[1]
        return Server(self, p, port, token, url, self.root / f'server-{port}.log')

    def tmux(self, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run(['tmux', '-L', self.sock, *args], capture_output=True, text=True)

    def tmux_sessions(self) -> list[str]:
        r = self.tmux('list-sessions', '-F', '#{session_name}')
        return [l for l in r.stdout.split('\n') if l]

    def attach_clients(self) -> list[str]:
        """node-pty `tmux attach` clients of OUR socket still alive."""
        r = subprocess.run(['pgrep', '-af', f'tmux -L {self.sock} attach'], capture_output=True, text=True)
        return [l for l in r.stdout.split('\n') if l and 'pgrep' not in l]

    def agent_procs(self) -> list[str]:
        r = subprocess.run(['pgrep', '-af', str(FAKE_AGENT)], capture_output=True, text=True)
        out = []
        for l in r.stdout.split('\n'):
            if not l or 'pgrep' in l:
                continue
            pid = int(l.split()[0])
            try:
                if str(self.root) in Path(f'/proc/{pid}/environ').read_bytes().decode(errors='ignore'):
                    out.append(l)
            except OSError:
                pass
        return out

    def tmux_cpu_seconds(self) -> float:
        """utime+stime summed over the tmux server and all tmux clients of our socket."""
        total = 0.0
        r = subprocess.run(['pgrep', '-f', f'tmux -L {self.sock}'], capture_output=True, text=True)
        for pid in r.stdout.split():
            try:
                stat = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
                total += (int(stat[11]) + int(stat[12])) / os.sysconf('SC_CLK_TCK')
            except OSError:
                pass
        return total

    def cleanup(self) -> None:
        self.tmux('kill-server')
        for p in self.procs:
            if p.poll() is None:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except OSError:
                    pass
        for pid_l in self.agent_procs():
            try:
                os.kill(int(pid_l.split()[0]), signal.SIGKILL)
            except OSError:
                pass


class Server:
    def __init__(self, env: Env, proc: subprocess.Popen, port: int, token: str, url: str, log: Path) -> None:
        self.env, self.proc, self.port, self.token, self.url, self.log = env, proc, port, token, url, log
        self.base = f'http://127.0.0.1:{port}'

    def stop(self, sig: int = signal.SIGTERM, wait: float = 10.0) -> bool:
        if self.proc.poll() is None:
            self.proc.send_signal(sig)
        end = time.time() + wait
        while time.time() < end and self.proc.poll() is None:
            time.sleep(0.1)
        return self.proc.poll() is not None

    def cpu_seconds(self) -> float:
        """utime+stime of the server process in seconds."""
        stat = Path(f'/proc/{self.proc.pid}/stat').read_text().rsplit(')', 1)[1].split()
        return (int(stat[11]) + int(stat[12])) / os.sysconf('SC_CLK_TCK')

    def rss_mb(self) -> float:
        for line in Path(f'/proc/{self.proc.pid}/status').read_text().split('\n'):
            if line.startswith('VmRSS'):
                return int(line.split()[1]) / 1024
        return 0.0


class PtyProc:
    """A child process on a real pseudo-terminal, with a background reader."""

    def __init__(self, argv: list[str], env: dict[str, str], cwd: str | Path, cols: int = 130, rows: int = 36) -> None:
        self.master, slave = os.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

        def pre() -> None:
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        self.proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave, env=env, cwd=str(cwd), preexec_fn=pre, close_fds=True)
        os.close(slave)
        self.buf = ''
        self._lock = threading.Lock()
        self._stop = False
        self._t = threading.Thread(target=self._read, daemon=True)
        self._t.start()

    def _read(self) -> None:
        while not self._stop:
            try:
                r, _, _ = select.select([self.master], [], [], 0.2)
                if not r:
                    continue
                data = os.read(self.master, 65536)
                if not data:
                    break
                with self._lock:
                    self.buf += data.decode('utf8', 'replace')
            except OSError:
                break

    def text(self) -> str:
        with self._lock:
            return strip_ansi(self.buf)

    def send(self, s: str) -> None:
        os.write(self.master, s.encode())

    def wait_for(self, pattern: str, timeout: float = 15.0) -> bool:
        return bool(wait_for(lambda: re.search(pattern, self.text()), timeout))

    def alive(self) -> bool:
        return self.proc.poll() is None

    def close(self) -> None:
        self._stop = True
        if self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except OSError:
                pass
        try:
            os.close(self.master)
        except OSError:
            pass
