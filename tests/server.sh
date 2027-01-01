#!/usr/bin/env bash
# Run the full server suite from a checkout that has the patches applied.
# Usage: tests/server.sh <checkout with its npm dependencies installed> [test files]
set -euo pipefail
cd -- "${1:?Pass a checkout with the DevNow patches applied.}"
shift
upstream=${DEVNOW_UPSTREAM_DIR:-/usr/lib/node_modules/@cloudcli-ai/cloudcli}
# `npm ci --ignore-scripts` leaves out the native parts; the installed release has them.
[[ -d node_modules/better-sqlite3/build ]] ||
    cp -r -- "$upstream/node_modules/better-sqlite3/build" node_modules/better-sqlite3/
if [[ ! -e node_modules/@vscode/ripgrep/bin/rg ]]; then
    mkdir -p node_modules/@vscode/ripgrep/bin
    cp -- "$upstream"/node_modules/@vscode/ripgrep-*/bin/rg node_modules/@vscode/ripgrep/bin/
fi
# Off /tmp: the Codex sandbox leaves an empty /tmp/.git there, and skill lookup takes the topmost git root.
home=$(mktemp -d -p /var/tmp) tmp=$(mktemp -d -p /var/tmp)
trap 'rm -rf -- "$home" "$tmp"' EXIT
(($#)) || set -- 'server/**/*.test.ts' 'server/**/*.test.js'
# A clean environment: a running DevNow's own variables would change what the tests see.
env -i HOME="$home" TMPDIR="$tmp" PATH=/usr/local/bin:/usr/bin:/bin \
    npx tsx --tsconfig server/tsconfig.json --test --test-reporter="${REPORTER:-dot}" --test-concurrency=8 "$@"
