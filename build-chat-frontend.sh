#!/usr/bin/env bash
# Compile the chat panel against the exact upstream frontend used by this installation.
set -euo pipefail
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source_dir=${1:?Pass a checkout of CloudCLI v1.37.11 with its npm dependencies installed.}
cd -- "$source_dir"
[[ "$(git rev-parse HEAD)" == de4c768b04a162aa81667086e5599cab5713699a ]]
# The checkout and its ~1.7 GB node_modules would live in RAM on tmpfs, and the
# build itself peaks near 1.9 GB.
for dir in . "${2:-dist}"; do
    mkdir -p -- "$dir"
    if [[ "$(stat -f -c %T -- "$dir")" == tmpfs ]]; then
        echo "Build outside tmpfs: $dir is held in memory." >&2
        exit 1
    fi
done
for patch in "$project_dir/chat-panel/"{composer,composer-markdown,task-transcript,conversation-scroll,chat-information-menu,project-wizard,appearance,devnow-branding,sidebar-plugin-polish,workspace,quick-settings,markdown,editor-dependencies,editor-highlighting,drafts,chat-layout,prompt-scroll,devnow-releases,provider-plugins,resolved-session-send,transcript-row-sizing,attachment-size,copy-blocks,app-update,schedule-new-chat,frontend-release-notice,scheduled-message-edit,project-order,codex-questions,token-usage,session-id-title,codex-tool-progress,background-steer,codex-subagent-refresh,composer-typing,upstream-tests,model-refresh,color-themes,layout}.patch; do
    if ! git apply --reverse --check "$patch" 2>/dev/null; then
        git apply --check "$patch"
        git apply "$patch"
    fi
done
if [[ ! -x node_modules/.bin/vite ]] || ! node -e 'require.resolve("@codemirror/language-data")'; then
    npm ci --ignore-scripts --no-audit --no-fund --include=dev
fi
cp "$project_dir/chat-panel/"{ChatControlPanel.tsx,ComposerMarkdown.tsx,TokenUsagePopover.tsx,tasks.ts,token-usage.ts,usage.ts} src/modules/chat/composer/
cp "$project_dir/chat-panel/ProviderPlugins.tsx" src/modules/settings/tabs/agents-settings/sections/content/
devnow_version=$(node "$project_dir/devnow-version.mjs")
DEVNOW_VERSION=$devnow_version npm run build:client -- --outDir "${2:-dist}" --emptyOutDir
printf '%s\n' "$devnow_version" > "${2:-dist}/.devnow-version"
