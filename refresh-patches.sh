#!/usr/bin/env bash
# Write patches/ from a git checkout of the upstream release that holds DevNow's changes,
# one patch per module, so every changed file is in exactly one patch.
set -euo pipefail
project_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
cd -- "${1:?Pass the checkout with the DevNow changes.}"
base=de4c768b04a162aa81667086e5599cab5713699a
git add --intent-to-add --all
staging=$(mktemp -d -- "$project_dir/patches/.staging-XXXXXX")
trap 'rm -rf -- "$staging"' EXIT
mkdir -- "$staging/client" "$staging/server"
git diff --name-only --no-renames "$base" | while read -r file; do
    case $file in
        server/modules/*) name=server/$(cut -d/ -f3 <<<"$file") ;;
        server/*) name=server/core ;;
        src/modules/*) name=client/$(cut -d/ -f3 <<<"$file") ;;
        src/shared/*) name=client/shared ;;
        *) name=client/app ;;
    esac
    git diff --binary --full-index --no-renames "$base" -- "$file" >> "$staging/$name.patch"
done
rm -rf -- "$project_dir/patches/client" "$project_dir/patches/server"
mv -- "$staging/client" "$staging/server" "$project_dir/patches/"
