#!/usr/bin/env bash
# Build, then run the browser end-to-end test against the real server (temp homes, own tmux socket).
#   test/e2e/run.sh            build + run
#   test/e2e/run.sh --no-build [e2e.py args...]
set -euo pipefail
cd "$(dirname "$0")/../.."
if [ "${1:-}" = "--no-build" ]; then shift; else npm run build >/dev/null; fi
exec python3 test/e2e/e2e.py "$@"
