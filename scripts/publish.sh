#!/bin/sh
# Packs the SDK (the same pack the package check tests) and publishes that file to GitHub Packages.
# Needs NODE_AUTH_TOKEN: a token that may write packages (in the Release workflow, the workflow's own).
#   scripts/publish.sh            publish
#   scripts/publish.sh --dry-run  pack and show what would be published; nothing is uploaded (npm still asks the
#                                 registry what versions exist)
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Packing runs the build. The build gets no token: only the upload below does.
NODE_AUTH_TOKEN='' bun pm pack --destination "$work" >/dev/null
tarball=$(ls "$work"/*.tgz)
# npm reads the token from the environment when it sends the request; it is never written to disk.
# shellcheck disable=SC2016
printf '%s\n' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' >"$work/npmrc"
if [ "${1:-}" = "--dry-run" ]; then
  NODE_AUTH_TOKEN=${NODE_AUTH_TOKEN:-none} npm publish "$tarball" --registry https://npm.pkg.github.com --userconfig "$work/npmrc" --ignore-scripts --dry-run
else
  : "${NODE_AUTH_TOKEN:?set NODE_AUTH_TOKEN to a token that may write packages}"
  npm publish "$tarball" --registry https://npm.pkg.github.com --userconfig "$work/npmrc" --ignore-scripts
fi
