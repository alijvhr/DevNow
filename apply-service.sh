#!/usr/bin/env bash
# Switch the existing service to the validated DevNow build.
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
dropin=/etc/systemd/system/cloudcli.service.d/95-local-native.conf
entry="$project_dir/runtime/dist-server/server/modules/cli/cli.js"
test -r "$entry"
test -r "$project_dir/runtime/dist/.devnow-version"
test "$(cat "$project_dir/runtime/dist/.devnow-version")" = "$(jq -er '.version' "$project_dir/runtime/package.json")"

runtime_group=$(systemctl show cloudcli --property=ControlGroup --value)
main_pid=$(systemctl show cloudcli --property=MainPID --value)
test "$main_pid" -gt 1
while read -r pid; do
    if [[ "$pid" == "$main_pid" || ! -e "/proc/$pid/cmdline" ]]; then
        continue
    fi
    if ! tr '\0' '\n' <"/proc/$pid/cmdline" | rg -q '^/root/\.claude-code-ui/plugins/[^/]+/.+'; then
        printf '%s\n' "DevNow has a process outside its plugin backends (PID $pid). Service restart skipped." >&2
        exit 1
    fi
done <"/sys/fs/cgroup$runtime_group/cgroup.procs"

install -d -m 0755 -- "$(dirname "$dropin")"
staging=$(mktemp -d "$(dirname "$dropin")/.devnow-XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
if [[ -e "$dropin" ]]; then cp -p -- "$dropin" "$staging/previous"; fi

rollback() {
    if [[ -e "$staging/previous" ]]; then
        mv -- "$staging/previous" "$dropin"
    else
        rm -f -- "$dropin"
    fi
    systemctl daemon-reload
    systemctl restart cloudcli
}
cat >"$staging/next" <<UNIT
[Unit]
Description=DevNow

[Service]
OOMPolicy=continue
ExecStart=
ExecStart=/usr/bin/node "$entry" start
UNIT
mv -- "$staging/next" "$dropin"
trap rollback ERR
systemctl daemon-reload
systemctl restart cloudcli
ready=false
for ((attempt = 0; attempt < 40; attempt++)); do
    if curl -fsS --max-time 1 http://127.0.0.1:3001/health >/dev/null 2>&1 &&
        jq -e --arg runtime "$project_dir/runtime" '.appRoot == $runtime' /root/.cloudcli/local-server.json >/dev/null 2>&1; then
        ready=true
        break
    fi
    sleep 0.25
done
test "$ready" = true
trap - ERR
systemctl show cloudcli --property=ActiveState,MainPID
