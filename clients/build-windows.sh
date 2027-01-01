#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
cargo build --locked --release --target x86_64-pc-windows-gnu --bin devnow-client
out="$(realpath "${CARGO_TARGET_DIR:-target}/x86_64-pc-windows-gnu/release")"
loader=$(find "$out/build" -path '*/out/x64/WebView2Loader.dll' -print -quit)
test -f "$loader"
makensis -V2 "-DVERSION=${DEVNOW_VERSION:-0.1.0}" "-DOUT=$out" "-DLOADER=$loader" windows.nsi
