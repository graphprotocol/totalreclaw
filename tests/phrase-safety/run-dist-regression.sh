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
    echo 'export const ok = 1;' > "$WORK/repo/skill/plugin/postinstall.mjs"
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

tree
rm "$WORK/repo/client/dist/ok.js"
expect 1 true "an empty dist folder fails"

tree
if [[ "$(id -u)" != 0 ]]; then
    chmod 000 "$WORK/repo/client/dist/ok.js"
    expect 1 true "a file that cannot be read fails"
    chmod 644 "$WORK/repo/client/dist/ok.js"
fi

tree
mkdir -p "$WORK/bin"
printf '#!/bin/sh\nexit 2\n' > "$WORK/bin/grep"
chmod +x "$WORK/bin/grep"
PATH="$WORK/bin:$PATH" expect 1 true "a grep error fails"

tree
mv "$WORK/repo/client/dist" "$WORK/repo/client/out"
echo 'return { mnemonic: phrase };' > "$WORK/repo/client/out/tool.js"
ln -s out "$WORK/repo/client/dist"
expect 1 true "a dist folder that is a link is read"

tree
echo 'return { mnemonic: phrase };' > "$WORK/repo/client/dist/tool.mjs"
expect 1 true ".mjs files are read"

tree
printf 'const a = "\0"; return { mnemonic: phrase };\n' > "$WORK/repo/client/dist/tool.js"
expect 1 true "a file with a NUL byte is read"

tree
echo 'return { recovery_phrase: state.mnemonic };' > "$WORK/repo/client/dist/tool.js"
expect 1 true "no word on the line allows it"

tree
mkdir -p "$WORK/repo/skill/plugin/dist/subgraph"
printf '%s\n%s\n' "$ALLOWED" "$ALLOWED" > "$WORK/repo/$ALLOWED_FILE"
expect 1 true "an allowed line used more often than counted fails"

tree
printf '%s\n' 'if (creds.recovery_phrase === phrase) return;' > "$WORK/repo/client/dist/tool.js"
expect 0 true "a comparison is not an emission"

for line in 'return { mnemonic };' 'return { ok: true, mnemonic };' 'return { recovery_phrase, ok };' '    mnemonic,' "out = { 'mnemonic': phrase };" "out = { 'recovery_phrase': phrase };" 'out["mnemonic"] = phrase;' "out = { ['recovery_phrase']: phrase };"; do
    tree
    echo "$line" > "$WORK/repo/client/dist/tool.js"
    expect 1 true "flagged: $line"
done

tree
printf '%s\n' '/* a */ return { mnemonic: phrase };' > "$WORK/repo/client/dist/tool.js"
expect 1 true "code after a closed comment is checked"

tree
printf '%s\n' ' * a */ return { mnemonic: phrase };' > "$WORK/repo/client/dist/tool.js"
expect 1 true "code after the last line of a comment is checked"

tree
printf '%s\n' '/* a */ /* b */ return { mnemonic: phrase };' > "$WORK/repo/client/dist/tool.js"
expect 1 true "code after two closed comments is checked"

tree
printf '%s\n' '/** mnemonic: the phrase */' '/* mnemonic: a */ // mnemonic: b' ' * mnemonic: c' '/* mnemonic: d */ const ok = 1;' > "$WORK/repo/client/dist/tool.js"
expect 0 true "a match inside a comment passes"

tree
echo 'const out = { mnemonic: phrase };' > "$WORK/repo/skill/plugin/postinstall.mjs"
expect 1 true "the shipped postinstall file is read"

# The MCP resolver's lines (#984): once each, in their own file only.
RESOLVER=mcp/dist/subgraph/credentials.js
resolver_lines() {
    printf '        %s\n' \
        "return { kind: 'mnemonic', mnemonic: phrase };" \
        "return { kind: 'mnemonic', mnemonic: phrase, phraseWarning: 'non_canonical_whitespace' };" \
        "return storedPhraseCredential(phrase, 'env') ?? { kind: 'mnemonic', mnemonic: phrase };"
}
resolver_tree() {
    tree
    mkdir -p "$WORK/repo/mcp/dist/subgraph"
    resolver_lines > "$WORK/repo/$RESOLVER"
}

resolver_tree
expect 0 true "the resolver lines pass in their own file"

resolver_tree
echo 'return { content: JSON.stringify({ ok: true, mnemonic: phrase }) };' >> "$WORK/repo/$RESOLVER"
expect 1 true "an output line with the phrase in the resolver file fails"

resolver_tree
resolver_lines >> "$WORK/repo/$RESOLVER"
expect 1 true "a resolver line a second time fails"

tree
for d in "${DISTS[@]}"; do rm -rf "$WORK/repo/$d"; done
rm "$WORK/repo/skill/plugin/postinstall.mjs"
expect 1 "" "nothing scanned fails, also outside CI"

[[ "$failures" == 0 ]] || exit 1
