#!/bin/sh
# Prints the release after $1 (vX.Y.Z; none: v1.0.0) for the commit messages on stdin, read as conventional commits:
# "type!:" or "BREAKING CHANGE:" → major, "feat:" → minor, anything else → patch. Used by workflows/release.yaml.
set -eu
log=$(cat)
[ -n "${1:-}" ] || { echo v1.0.0; exit 0; }
IFS=. read -r major minor patch <<VERSION
${1#v}
VERSION
if printf '%s\n' "$log" | grep -qE '^[a-z]+(\([^)]*\))?!:|^BREAKING[ -]CHANGE:'; then
    major=$((major + 1)) minor=0 patch=0
elif printf '%s\n' "$log" | grep -qE '^feat(\([^)]*\))?:'; then
    minor=$((minor + 1)) patch=0
else
    patch=$((patch + 1))
fi
echo "v$major.$minor.$patch"
