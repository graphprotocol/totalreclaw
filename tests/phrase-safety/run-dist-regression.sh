#!/usr/bin/env bash
#
# Regression tests for scripts/check-phrase-safety-dist.sh (#984). Each case
# copies the guard into a temporary tree with its own dist/ folders.
#
# Usage: tests/phrase-safety/run-dist-regression.sh

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DISTS=(mcp/dist skill/plugin/dist skill-nanoclaw/dist client/dist)
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

tree() {
    rm -rf "$WORK/repo"
    mkdir -p "$WORK/repo/scripts"
    cp "$REPO_ROOT/scripts/check-phrase-safety-dist.sh" "$WORK/repo/scripts/"
    for d in "${DISTS[@]}"; do
        mkdir -p "$WORK/repo/$d"
        echo 'export const ok = 1;' > "$WORK/repo/$d/ok.js"
    done
}

# expect <exit code> <CI value> <name>
expect() {
    CI="$2" bash "$WORK/repo/scripts/check-phrase-safety-dist.sh" >"$WORK/out" 2>&1
    local got=$?
    if [[ "$got" == "$1" ]]; then
        echo "ok - $3"
    else
        echo "not ok - $3 (exit $got, want $1)"
        sed 's/^/    /' "$WORK/out" | head -5
        failures=$((failures + 1))
    fi
}

ALLOWED='        mnemonic: CONFIG.recoveryPhrase,'
ALLOWED_FILE=skill/plugin/dist/subgraph/subgraph-store.js

tree
expect 0 true "clean trees pass"

tree
rm -rf "$WORK/repo/client/dist"
expect 1 true "in CI a missing dist folder fails"
expect 0 "" "outside CI a missing dist folder is skipped"

tree
mkdir -p "$WORK/repo/skill/plugin/dist/subgraph"
echo "$ALLOWED" > "$WORK/repo/$ALLOWED_FILE"
expect 0 true "an allowed line in its own file passes"

tree
echo "$ALLOWED" > "$WORK/repo/skill/plugin/dist/other.js"
expect 1 true "the same line in another file fails"

tree
mkdir -p "$WORK/repo/skill/plugin/dist/subgraph"
echo "$ALLOWED out.mnemonic = phrase;" > "$WORK/repo/$ALLOWED_FILE"
expect 1 true "an allowed line with more on it fails"

tree
echo 'return { ok: true, mnemonic: phrase };' > "$WORK/repo/skill/plugin/dist/tool.js"
expect 1 true "a payload with the phrase fails"

[[ "$failures" == 0 ]] || exit 1
