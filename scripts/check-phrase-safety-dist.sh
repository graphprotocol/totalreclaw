#!/usr/bin/env bash
#
# check-phrase-safety-dist.sh — companion to check-phrase-safety.sh that
# scans COMPILED JavaScript / TypeScript dist artifacts for source-emitted
# recovery-phrase strings inside tool-response payloads.
#
# WHY THIS EXISTS
# ---------------
# `check-phrase-safety.sh` (the markdown-only guard) catches "display the
# phrase" copy in human-facing docs / SKILL.md. That's necessary but not
# sufficient: a separate vector is source code that BUILDS a JSON tool
# response with `recovery_phrase` (or `mnemonic`) as a key. The MCP server
# `totalreclaw_setup` tool used to do exactly that — every agent invoking
# the tool received the user's BIP-39 mnemonic in its LLM context. The
# 3.2.1 hotfix removed the tool, and this script is the regression guard.
#
# WHAT IT SCANS
# -------------
# Every `.js`, `.mjs` and `.cjs` file under each compiled dist/ tree we ship to a registry:
#   - mcp/dist/                  (npm: @totalreclaw/mcp-server)
#   - skill/plugin/dist/         (npm: @totalreclaw/totalreclaw)
#   - skill-nanoclaw/dist/       (npm: @totalreclaw/skill-nanoclaw)
#   - client/dist/               (npm: @totalreclaw/client)
#
# The script does not build; CI builds all four first. With `CI` set, a missing
# tree fails. Without it, a missing tree is skipped. An empty tree, a file that
# cannot be read and an error of `grep` or `find` always fail.
#
# WHAT IT FLAGS
# -------------
# Any line that emits `recovery_phrase` or `mnemonic` AS AN OBJECT KEY in
# the JS — i.e. the shape that JSON.stringify() writes into a tool result
# payload. Legitimate lines are listed one by one in ALLOWED_LINES.
#
# Comment-only lines and source-map files are skipped.
#
# Usage:
#   scripts/check-phrase-safety-dist.sh                # scan, exits 0/1
#   PHRASE_SAFETY_DIST_DEBUG=1 scripts/check-phrase-safety-dist.sh
#                                                      # print every match
#
# Exit codes:
#   0 — clean (no violations)
#   1 — a phrase-emission shape that is not listed, or a tree it could not read

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

# Compiled dist trees to scan. We don't scan node_modules (untrusted vendor
# code) or test fixtures — only OUR shipping artifacts.
DIST_PATHS=(
    "mcp/dist"
    "skill/plugin/dist"
    "skill-nanoclaw/dist"
    "client/dist"
    # shipped next to dist/
    "skill/plugin/postinstall.mjs"
)

# Forbidden emission patterns. Each pattern is an extended-regex matched
# against ONE line of compiled JS. We look for the JSON-shape "key:" /
# "key" : / .key = forms — i.e. response-payload shapes.
#
# Comment lines and source-map files are stripped before matching (see
# the awk filter below).
EMISSION_PATTERNS=(
    # `recovery_phrase: <expr>` (JS unquoted key in object literal)
    '\brecovery_phrase[[:space:]]*:'
    # `"recovery_phrase": <expr>` (JS quoted key)
    '"recovery_phrase"[[:space:]]*:'
    # `<obj>.recovery_phrase = <expr>` (assignment to a result object)
    '\.recovery_phrase[[:space:]]*=[^=]'
    # `mnemonic: <expr>` (unquoted key — needs allow-context filter
    # because legitimate persistence uses this key too)
    '\bmnemonic[[:space:]]*:'
    # `"mnemonic": <expr>`
    '"mnemonic"[[:space:]]*:'
    # `<obj>.mnemonic = <expr>` (assignment)
    '\.mnemonic[[:space:]]*=[^=]'
    # the short form of a key, in an object or on its own line
    '(,|(^|[^$])[{])[[:space:]]*(mnemonic|recovery_phrase)[[:space:]]*[,}]'
    '^[[:space:]]*(mnemonic|recovery_phrase),?[[:space:]]*$'
    # single quotes, and a key in brackets
    "'(mnemonic|recovery_phrase)'[[:space:]]*:"
    "\[[\"'](mnemonic|recovery_phrase)[\"']\][[:space:]]*(=[^=]|:)"
)

# Lines that were read and are allowed, each as `count|file|line without
# indent` (#984). The whole line must match, in that file only, and at most
# `count` times. They read or write credentials.json or keep the phrase in
# memory; none is a tool or command output. The NanoClaw line is a placeholder
# in setup instructions. Three lines of mcp credentials.js hand the stored
# phrase from the resolver to the server's own start, which derives the keys
# (#926, #942); it does not reach a tool answer or a log.
ALLOWED_LINES=(
    '1|skill/plugin/dist/cli/tr-cli.js|(typeof creds.recovery_phrase === '\''string'\'' && creds.recovery_phrase.trim()) ||'
    '1|skill/plugin/dist/fs-helpers.js|const alias = typeof creds.recovery_phrase === '\''string'\'' ? creds.recovery_phrase.trim() : '\'''\'';'
    '1|skill/plugin/dist/fs-helpers.js|const updated = { ...parsed, mnemonic: existingMnemonic };'
    '1|skill/plugin/dist/fs-helpers.js|mnemonic: existingMnemonic,'
    '2|skill/plugin/dist/fs-helpers.js|mnemonic: newMnemonic,'
    '1|skill/plugin/dist/index.js|(typeof existing?.recovery_phrase === '\''string'\'' && existing.recovery_phrase.trim()) ||'
    '1|skill/plugin/dist/index.js|credsToSave.mnemonic = masterPassword;'
    '1|skill/plugin/dist/pairing/onboarding-cli.js|(typeof creds?.recovery_phrase === '\''string'\'' && creds.recovery_phrase.trim().length > 0);'
    '1|skill/plugin/dist/subgraph/subgraph-store.js|mnemonic: CONFIG.recoveryPhrase,'
    '1|skill-nanoclaw/dist/onboarding/first-run.js|{ "mnemonic": "word1 word2 ... word12", "scope_address": "0x..." }'
    '1|mcp/dist/index.js|mnemonic: state.mnemonic,'
    '1|mcp/dist/subgraph/chain-config.js|overrides.mnemonic = input.mnemonic;'
    '1|mcp/dist/subgraph/credentials.js|return { kind: '\''mnemonic'\'', mnemonic: envPhrase.trim() };'
    '1|mcp/dist/subgraph/credentials.js|return { kind: '\''mnemonic'\'', mnemonic: trimmed };'
    '1|mcp/dist/subgraph/credentials.js|return { kind: '\''mnemonic'\'', mnemonic: phrase };'
    '1|mcp/dist/subgraph/credentials.js|return { kind: '\''mnemonic'\'', mnemonic: phrase, phraseWarning: '\''non_canonical_whitespace'\'' };'
    '1|mcp/dist/subgraph/credentials.js|return storedPhraseCredential(phrase, '\''env'\'') ?? { kind: '\''mnemonic'\'', mnemonic: phrase };'
    '1|mcp/dist/subgraph/store.js|mnemonic: process.env.TOTALRECLAW_RECOVERY_PHRASE || '\'''\'','
    '1|mcp/dist/cli/setup.js|mnemonic,'
    '1|mcp/dist/index.js|mnemonic,'
    '1|mcp/dist/pair-remote-client.js|result = await opts.completePairing({ mnemonic, session });'
    '1|mcp/dist/tools/pair.js|completePairing: async ({ mnemonic }) => {'
    '1|mcp/dist/tools/pair.js|mnemonic,'
    '1|skill/plugin/dist/index.js|completePairing: async ({ mnemonic }) => {'
    '1|skill/plugin/dist/index.js|const next = { ...stripAccountFields(creds), mnemonic };'
    '1|skill/plugin/dist/pairing/onboarding-cli.js|function writeCredsAndState(credentialsPath, statePath, mnemonic, createdBy) {'
    '1|skill/plugin/dist/pairing/onboarding-cli.js|const creds = { mnemonic };'
    '1|skill/plugin/dist/pairing/onboarding-cli.js|const state = writeCredsAndState(credentialsPath, statePath, mnemonic, '\''generate'\'');'
    '1|skill/plugin/dist/pairing/onboarding-cli.js|state = writeCredsAndState(inputs.credentialsPath, inputs.statePath, mnemonic, action === '\''generate'\'' ? '\''generate'\'' : '\''import'\'');'
    '1|skill/plugin/dist/pairing/pair-cli-relay.js|completePairing: async ({ mnemonic }) => {'
    '1|skill/plugin/dist/pairing/pair-cli-relay.js|const next = { ...base, mnemonic, salt: saltB64 };'
    '1|skill/plugin/dist/pairing/pair-http.js|finish = await cfg.completePairing({ mnemonic, session });'
    '1|skill/plugin/dist/pairing/pair-http.js|completePairing: async ({ mnemonic }) => {'
    '1|skill/plugin/dist/pairing/pair-http.js|return cfg.completePairing({ mnemonic, session: sessionLike });'
    '1|skill/plugin/dist/pairing/pair-remote-client.js|completion = await opts.completePairing({ mnemonic, session });'
)

# Partial-phrase patterns (#670). `totalreclaw_account` returned
# `recovery_phrase_hint: "<first> ... <last>"`, built by splitting
# `subgraphState.mnemonic`. Two of twelve words in model context shrink the
# brute-force space. These are checked WITHOUT ALLOW_CONTEXT_RE: that list
# allows `subgraphState.mnemonic`, which is exactly what the leak read. No
# shipped code has a legitimate use for these shapes. Word-count checks
# (`mnemonic.split(/\s+/).length`) are not flagged; only indexing or
# slicing the split words is.
SLICE_PATTERNS=(
    # a key or identifier naming a hint of the phrase
    '\b(recovery_phrase|mnemonic|phrase)_hint\b'
    '\b(mnemonic|recoveryPhrase)Hint\b'
    # split a phrase, then index / slice the words on the same line
    '\b(mnemonic|phrase)\??\.split\([^)]*\)[[:space:]]*(\[|\.slice\(|\.at\()'
    # split the in-memory managed-service phrase at all
    '[Ss]tate\??\.mnemonic\??\.split\('
)

violations=0
debug="${PHRASE_SAFETY_DIST_DEBUG:-0}"
used=()

fail() {
    echo "PHRASE-SAFETY-DIST VIOLATION $1"
    violations=$((violations + 1))
}

# Every .js, .mjs and .cjs file of a tree, links followed.
dist_files() {
    find -L "$1" -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \)
}

# Sets `code` to what a line holds besides the comments it starts with.
code_part() {
    code="$1"
    while true; do
        case "$code" in
            "//"*) code="" ;;
            "/*"*|"*"*)
                if [[ "$code" == *"*/"* ]]; then
                    code="${code#*\*/}"
                    code="${code#"${code%%[![:space:]]*}"}"
                    continue
                fi
                code=""
                ;;
        esac
        return 0
    done
}

# matches <file> <pattern>...: `line:content` of every matching line that is
# more than a comment. -a reads a file with a NUL byte as text. Returns 2 when
# grep could not look.
matches() {
    local file="$1" rc=0 out hit stripped
    shift
    local args=()
    for pat in "$@"; do args+=(-e "$pat"); done
    out="$(grep -anE "${args[@]}" "$file")" || rc=$?
    [[ "$rc" -le 1 ]] || return 2
    while IFS= read -r hit; do
        [[ -n "$hit" ]] || continue
        stripped="$(echo "${hit#*:}" | sed -e 's/^[[:space:]]*//')"
        code_part "$stripped"
        [[ -n "$code" ]] || continue
        if [[ "$code" != "$stripped" ]]; then
            # The match must be in the code, not in the comment before it.
            rc=0
            grep -aqE "${args[@]}" <<< "$code" || rc=$?
            [[ "$rc" -le 1 ]] || return 2
            [[ "$rc" == 0 ]] || continue
        fi
        echo "${hit%%:*}:$stripped"
    done <<< "$out"
}

# True when the line is in ALLOWED_LINES and its count is not used up.
allowed() {
    local i entry count
    for i in "${!ALLOWED_LINES[@]}"; do
        entry="${ALLOWED_LINES[$i]}"
        count="${entry%%|*}"
        [[ "${entry#*|}" == "$1|$2" ]] || continue
        used[$i]=$((${used[$i]:-0} + 1))
        [[ "${used[$i]}" -le "$count" ]]
        return
    done
    return 1
}

count=0
for dist_dir in "${DIST_PATHS[@]}"; do
    if [[ ! -e "$dist_dir" ]]; then
        # In CI every listed tree must have been built.
        if [[ -n "${CI:-}" ]]; then
            fail ": $dist_dir is not built (CI must build it before this scan)"
        elif [[ "$debug" == "1" ]]; then
            echo "Skipping $dist_dir (not built)"
        fi
        continue
    fi

    if ! files="$(dist_files "$dist_dir")"; then
        fail ": $dist_dir could not be listed"
    fi
    if [[ -z "$files" ]]; then
        fail ": $dist_dir holds no compiled file"
        continue
    fi

    while IFS= read -r jsfile; do
        [[ -n "$jsfile" ]] || continue
        count=$((count + 1))
        if ! emitted="$(matches "$jsfile" "${EMISSION_PATTERNS[@]}")" ||
            ! sliced="$(matches "$jsfile" "${SLICE_PATTERNS[@]}")"; then
            fail ": $jsfile could not be searched"
            continue
        fi
        while IFS= read -r hit; do
            [[ -n "$hit" ]] || continue
            # Not in a subshell: `allowed` counts.
            if allowed "$jsfile" "${hit#*:}"; then
                if [[ "$debug" == "1" ]]; then
                    echo "  ALLOW-LINE: $jsfile:$hit"
                fi
                continue
            fi
            fail ": $jsfile:$hit"
        done <<< "$emitted"
        while IFS= read -r hit; do
            [[ -n "$hit" ]] || continue
            fail "[partial-phrase]: $jsfile:$hit"
        done <<< "$sliced"
    done <<< "$(sort <<< "$files")"
done

if [[ "$count" -eq 0 ]]; then
    fail ": no compiled file was scanned"
fi

if [[ "$violations" -gt 0 ]]; then
    cat <<EOF

Found $violations phrase-emission shape(s) in compiled dist/.

Partial-phrase hits (#670) mean a code path hints at or slices the phrase
(e.g. first/last words). Any word of the phrase in model context is a leak.

A line of compiled JS is treated as a phrase-safety violation when it builds
\`recovery_phrase\` or \`mnemonic\` AS AN OBJECT KEY into JS source. Such a
shape, returned by an MCP / plugin tool handler, lands the user's BIP-39
recovery phrase inside the LLM's context window — that is forbidden.

Phrase-safety rule (CLAUDE.md): the recovery phrase MUST NEVER cross the
LLM context. Setup must follow the URL-driven install flow documented at
docs/guides/claude-code-setup.md (parity with OpenClaw + Hermes).

If a hit is a legitimate edge case (e.g. a NEW persisted-credential shape),
add that exact line to ALLOWED_LINES in scripts/check-phrase-safety-dist.sh.
Do NOT delete the rule. Raise a count only after reading the new use.

EOF
    exit 1
fi

echo "Phrase-safety dist scan: $count compiled .js file(s) clean across ${#DIST_PATHS[@]} dist tree(s)."
exit 0
