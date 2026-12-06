#!/usr/bin/env bash
# Compile the chat panel against the exact upstream frontend used by this installation.
set -euo pipefail
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
source_dir=${1:?Pass a checkout of CloudCLI v1.37.11 with its npm dependencies installed.}
cd -- "$source_dir"
[[ "$(git rev-parse HEAD)" == de4c768b04a162aa81667086e5599cab5713699a ]]
for patch in "$project_dir/chat-panel/"{composer,composer-markdown,task-transcript,conversation-scroll,chat-information-menu,project-wizard,appearance,devnow-branding,sidebar-plugin-polish,workspace,quick-settings,markdown,editor-dependencies,editor-highlighting}.patch; do
    if ! git apply --reverse --check "$patch" 2>/dev/null; then
        git apply --check "$patch"
        git apply "$patch"
    fi
done
if [[ ! -x node_modules/.bin/vite ]] || ! node -e 'require.resolve("@codemirror/language-data")'; then
    npm ci --ignore-scripts --no-audit --no-fund --include=dev
fi
cp "$project_dir/chat-panel/"{ChatControlPanel.tsx,ComposerMarkdown.tsx,tasks.ts,usage.ts} src/modules/chat/composer/
npm run build:client -- --outDir "${2:-dist}"
