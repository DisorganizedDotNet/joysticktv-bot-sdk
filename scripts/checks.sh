#!/bin/sh
# Every check CI runs, as one script, so a laptop runs exactly what GitHub Actions runs.
#   scripts/checks.sh <check> [<check>...]      scripts/checks.sh all
#
#   tests        bun test                              typecheck    tsc
#   migrations   the schema matches its migrations     audit        known-vulnerable dependencies (high and up fail)
#   secrets      gitleaks over the whole git history   workflows    actionlint + zizmor on .github/workflows
#   shell        shellcheck                            sast         semgrep
#
# The scanners run from their publishers' images, pinned by digest: nothing is installed, and a new release can't change
# what CI runs until the digest here changes. They get the repo read-only and, where they don't need it, no network.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"

GITLEAKS=ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f
ACTIONLINT=rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667
ZIZMOR=ghcr.io/zizmorcore/zizmor:1.33.1@sha256:ecd3ffe6158de1322e05a044ed43749bee12b1dccb7e1a7859bc6ac4b2a1c516
SEMGREP=semgrep/semgrep:1.188.0@sha256:6b9720fe4840fd9469f9189ce61a8cfa5ff6200c786e7ef5a822c3ec58f880c8

# Runs a scanner image with the repo mounted read-only at its own path (so paths in reports match).
# In a git worktree .git is a pointer to the main checkout, so that folder is mounted too.
scan() {
  net=$1
  shift
  common=$(cd "$(git rev-parse --git-common-dir)" && pwd)
  docker run --rm --quiet --network "$net" -v "$ROOT:$ROOT:ro" -v "$common:$common:ro" -w "$ROOT" \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e "GIT_CONFIG_VALUE_0=*" "$@"
}

check_tests() { bun test; }

check_typecheck() { bun run typecheck; }

# A schema change without its migration would only show up as a crash when a bot next starts.
check_migrations() {
  bun run db:generate >/dev/null
  # What generating just changed or added, whether or not the existing files are committed yet.
  changed=$(git diff --name-only -- src/storage/migrations; git ls-files --others --exclude-standard -- src/storage/migrations)
  if [ -n "$changed" ]; then
    echo "the schema and its migrations disagree (run db:generate and commit the result):" >&2
    echo "$changed" >&2
    return 1
  fi
}

check_audit() { bun audit --audit-level=high; }

check_secrets() { scan none "$GITLEAKS" git --redact --no-banner "$ROOT"; }

check_workflows() {
  scan none "$ACTIONLINT" -color
  scan none "$ZIZMOR" --offline --min-severity low .github
}

check_shell() {
  # shellcheck disable=SC2046
  shellcheck -S warning $(git ls-files '*.sh')
}

# Rule packs come from Semgrep's registry (hence the network); nothing about the repo is sent (--metrics=off).
check_sast() {
  scan bridge "$SEMGREP" semgrep scan --metrics=off --error --quiet \
    --config p/typescript --config p/javascript --config p/security-audit \
    --exclude node_modules --exclude dist .
}

[ $# -gt 0 ] || { sed -n '2,11p' "$0" >&2; exit 2; }
[ "$1" = all ] && set -- tests typecheck migrations audit secrets workflows shell sast
for check in "$@"; do
  echo "==== $check"
  case "$check" in
    tests) check_tests ;;
    typecheck) check_typecheck ;;
    migrations) check_migrations ;;
    audit) check_audit ;;
    secrets) check_secrets ;;
    workflows) check_workflows ;;
    shell) check_shell ;;
    sast) check_sast ;;
    *) echo "unknown check: $check" >&2; exit 2 ;;
  esac
done
