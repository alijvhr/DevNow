#!/usr/bin/env bash
# Restart devnow.service on the validated DevNow build when agent sessions are idle.
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
entry="$project_dir/runtime/dist-server/server/modules/cli/cli.js"
test -r "$entry"
test -r "$project_dir/runtime/dist/.devnow-version"
test "$(cat "$project_dir/runtime/dist/.devnow-version")" = "$(jq -er '.version' "$project_dir/runtime/package.json")"
if ! systemctl cat devnow | grep -qxF "ExecStart=/usr/bin/node $entry start"; then
    printf '%s\n' "devnow.service must run: ExecStart=/usr/bin/node $entry start" >&2
    exit 1
fi

main_pid=$(systemctl show devnow --property=MainPID --value)
# Agent turns and terminals are direct children of the server. Plugin backends' own children
# and detached daemons (Codex's managed app-server reparents to PID 1) are not agent work.
if [[ "$main_pid" -gt 1 ]]; then
    for pid in $(pgrep -P "$main_pid"); do
        if ! tr '\0' '\n' <"/proc/$pid/cmdline" 2>/dev/null | grep -Eq '^/root/\.claude-code-ui/plugins/[^/]+/.+'; then
            printf '%s\n' "DevNow has an active agent or terminal process (PID $pid: $(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null | cut -c1-100)). Service restart skipped." >&2
            exit 1
        fi
    done
fi

systemctl restart devnow
for ((attempt = 0; attempt < 40; attempt++)); do
    if curl -fsS --max-time 1 http://127.0.0.1:3001/health >/dev/null 2>&1 &&
        jq -e --arg runtime "$project_dir/runtime" '.appRoot == $runtime' /root/.cloudcli/local-server.json >/dev/null 2>&1; then
        systemctl show devnow --property=ActiveState,MainPID
        exit 0
    fi
    sleep 0.25
done
printf '%s\n' 'DevNow did not become healthy after the restart.' >&2
exit 1
