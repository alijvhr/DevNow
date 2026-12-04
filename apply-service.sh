#!/usr/bin/env bash
# Switch the installed CloudCLI service to the validated local build.
set -euo pipefail

project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
dropin=/etc/systemd/system/cloudcli.service.d/95-local-native.conf
entry="$project_dir/runtime/dist-server/server/modules/cli/cli.js"
test -r "$entry"
if [[ -e "$dropin" ]]; then
    printf '%s\n' "The local CloudCLI service override already exists at $dropin." >&2
    exit 1
fi

runtime_group=$(systemctl show cloudcli --property=ControlGroup --value)
main_pid=$(systemctl show cloudcli --property=MainPID --value)
test "$main_pid" -gt 1
while read -r pid; do
    if [[ "$pid" == "$main_pid" || ! -e "/proc/$pid/cmdline" ]]; then
        continue
    fi
    if ! tr '\0' '\n' <"/proc/$pid/cmdline" | rg -q '^/root/\.claude-code-ui/plugins/[^/]+/.+'; then
        printf '%s\n' "CloudCLI has a process outside its plugin backends (PID $pid). Service restart skipped." >&2
        exit 1
    fi
done <"/sys/fs/cgroup$runtime_group/cgroup.procs"

rollback() {
    rm -f -- "$dropin"
    systemctl daemon-reload
    systemctl restart cloudcli
}
trap rollback ERR
install -d -m 0755 -- "$(dirname "$dropin")"
cat >"$dropin" <<UNIT
[Service]
OOMPolicy=continue
ExecStart=
ExecStart=/usr/bin/node $entry start
UNIT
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
