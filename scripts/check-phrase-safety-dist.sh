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
# Every `.js` file under each compiled dist/ tree we ship to a registry:
#   - mcp/dist/                  (npm: @totalreclaw/mcp-server)
#   - skill/plugin/dist/         (npm: @totalreclaw/totalreclaw)
#   - skill-nanoclaw/dist/       (npm: @totalreclaw/skill-nanoclaw)
#   - client/dist/               (npm: @totalreclaw/client)
#
# The script does not build; CI builds all four first. With `CI` set, a missing
# tree fails. Without it, a missing tree is skipped.
#
# WHAT IT FLAGS
# -------------
# Any line that emits `recovery_phrase` or `mnemonic` AS AN OBJECT KEY in
# the JS — i.e. the shape that JSON.stringify() writes into a tool result
# payload. Allowed-context filters whitelist legitimate disk persistence
# (`credentials.json` reads / writes, the `SavedCredentials` shape) and
# top-level utility code (`generateMnemonic`, `validateMnemonic`,
# `mnemonicToAccount`, env-var handlers).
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
#   1 — at least one phrase-emission shape outside the safety whitelist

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
    '\.recovery_phrase[[:space:]]*='
    # `mnemonic: <expr>` (unquoted key — needs allow-context filter
    # because legitimate persistence uses this key too)
    '\bmnemonic[[:space:]]*:'
    # `"mnemonic": <expr>`
    '"mnemonic"[[:space:]]*:'
    # `<obj>.mnemonic = <expr>` (assignment)
    '\.mnemonic[[:space:]]*=[^=]'
)

# Allow-context regex: when one of these tokens is present on the SAME
# line, the line is NOT a tool-response emission and is skipped. This
# whitelists:
#   - SavedCredentials shape (disk-persistence object)
#   - readFileSync / writeFileSync (disk I/O for credentials.json)
#   - generateMnemonic / validateMnemonic / mnemonicToAccount /
#     mnemonicToSeedSync (BIP-39 utility entrypoints; not a payload)
#   - process.env / TOTALRECLAW_RECOVERY_PHRASE (env-var handling, not a
#     payload — this is how the user injects the phrase)
#   - subgraphState.mnemonic / state.mnemonic / parsed.mnemonic (in-memory
#     references that are READING from a stored object, not WRITING the
#     key into a tool response)
#   - description / inputSchema (tool schema metadata; the deleted tool's
#     schema describing `recovery_phrase` as an input is gone, but if any
#     OTHER tool legitimately documents the key in its description it's
#     not a payload emission)
#   - cli/setup (the standalone setup CLI runs in the user's terminal,
#     not in LLM context — see CLAUDE.md phrase-safety rule)
#   - explicit `= undefined` (defensive nulling)
#   - kind: 'mnemonic' (Option E Phase 2 / #581, P2-13): `mcp/src/subgraph
#     /credentials.ts`'s `ResolvedCredential` discriminated union
#     (`{ kind: 'mnemonic', mnemonic: ... } | { kind: 'bundle', bundle: ... }`)
#     is INTERNAL credential-resolution plumbing consumed only by
#     `index.ts`'s `main()`, which unpacks it into `SubgraphState` —
#     never serialised into a tool response. The `kind: 'mnemonic'` tag on
#     the same line is a distinctive marker no tool-response object in this
#     codebase pairs with a `mnemonic` field, so allowing it here cannot
#     mask a real leak. Mirrors the equivalent allowance added to
#     mcp/tests/phrase-safety-dist.test.ts's own FORBIDDEN_PATTERNS.
ALLOW_CONTEXT_RE='credentials\.json|writeFileSync|readFileSync|CREDENTIALS_PATH|SavedCredentials|generateMnemonic|validateMnemonic|mnemonicToAccount|mnemonicToSeedSync|process\.env|TOTALRECLAW_RECOVERY_PHRASE|subgraphState\.mnemonic|state\.mnemonic|parsed\.mnemonic|trimmed\.mnemonic|input\?\.\s*mnemonic|input\.mnemonic|description[[:space:]]*:|inputSchema|cli/setup|=[[:space:]]*undefined|kind[[:space:]]*:[[:space:]]*.mnemonic.'

# Lines that were read and are allowed, each as `file|line without indent`
# (#984). The whole line must match, in that file only. They read or write
# credentials.json or keep the phrase in memory; none is a tool or command
# output. The NanoClaw line is a placeholder in setup instructions.
ALLOWED_LINES=(
    'skill/plugin/dist/cli/tr-cli.js|(typeof creds.recovery_phrase === '\''string'\'' && creds.recovery_phrase.trim()) ||'
    'skill/plugin/dist/fs-helpers.js|const alias = typeof creds.recovery_phrase === '\''string'\'' ? creds.recovery_phrase.trim() : '\'''\'';'
    'skill/plugin/dist/fs-helpers.js|const updated = { ...parsed, mnemonic: existingMnemonic };'
    'skill/plugin/dist/fs-helpers.js|mnemonic: existingMnemonic,'
    'skill/plugin/dist/fs-helpers.js|mnemonic: newMnemonic,'
    'skill/plugin/dist/index.js|(typeof existing?.recovery_phrase === '\''string'\'' && existing.recovery_phrase.trim()) ||'
    'skill/plugin/dist/index.js|credsToSave.mnemonic = masterPassword;'
    'skill/plugin/dist/pairing/onboarding-cli.js|(typeof creds?.recovery_phrase === '\''string'\'' && creds.recovery_phrase.trim().length > 0);'
    'skill/plugin/dist/subgraph/subgraph-store.js|mnemonic: CONFIG.recoveryPhrase,'
    'skill-nanoclaw/dist/onboarding/first-run.js|{ "mnemonic": "word1 word2 ... word12", "scope_address": "0x..." }'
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

# In CI every listed tree must have been built: a skipped tree is not a clean one.
if [[ -n "${CI:-}" ]]; then
    for dist_dir in "${DIST_PATHS[@]}"; do
        if [[ ! -d "$dist_dir" ]]; then
            echo "PHRASE-SAFETY-DIST VIOLATION: $dist_dir is not built (CI must build it before this scan)"
            violations=$((violations + 1))
        fi
    done
fi

for dist_dir in "${DIST_PATHS[@]}"; do
    if [[ ! -d "$dist_dir" ]]; then
        if [[ "$debug" == "1" ]]; then
            echo "Skipping $dist_dir (not built)"
        fi
        continue
    fi

    while IFS= read -r jsfile; do
        for pat in "${EMISSION_PATTERNS[@]}"; do
            # `grep -nE -H` prints `path:line:matched`. We then strip
            # comment-only lines and allow-context lines.
            while IFS= read -r hit; do
                [[ -n "$hit" ]] || continue
                # `hit` is `path:line:content`. Extract content for
                # context check (everything after the SECOND colon).
                rest_after_path="${hit#*:}"      # strip "path:"
                content="${rest_after_path#*:}"  # strip "line:"

                # Skip comment-only lines (compiled JS may include
                # // ... comments preserved from TS).
                stripped="$(echo "$content" | sed -e 's/^[[:space:]]*//' )"
                case "$stripped" in
                    "//"*|"/*"*|"*"*)
                        if [[ "$debug" == "1" ]]; then
                            echo "  SKIP-COMMENT: $hit"
                        fi
                        continue
                        ;;
                esac

                allowed=0
                for entry in "${ALLOWED_LINES[@]}"; do
                    if [[ "$entry" == "${hit%%:*}|${stripped}" ]]; then
                        allowed=1
                        break
                    fi
                done
                if [[ "$allowed" == 1 ]]; then
                    if [[ "$debug" == "1" ]]; then
                        echo "  ALLOW-LINE: $hit"
                    fi
                    continue
                fi

                # Whitelist check.
                if echo "$content" | grep -iqE "$ALLOW_CONTEXT_RE"; then
                    if [[ "$debug" == "1" ]]; then
                        echo "  ALLOW: $hit"
                    fi
                    continue
                fi

                echo "PHRASE-SAFETY-DIST VIOLATION [$pat]: $hit"
                violations=$((violations + 1))
            done < <(grep -nHE "$pat" "$jsfile" 2>/dev/null || true)
        done
        for pat in "${SLICE_PATTERNS[@]}"; do
            while IFS= read -r hit; do
                [[ -n "$hit" ]] || continue
                rest_after_path="${hit#*:}"
                content="${rest_after_path#*:}"
                stripped="$(echo "$content" | sed -e 's/^[[:space:]]*//' )"
                case "$stripped" in
                    "//"*|"/*"*|"*"*)
                        if [[ "$debug" == "1" ]]; then
                            echo "  SKIP-COMMENT: $hit"
                        fi
                        continue
                        ;;
                esac
                echo "PHRASE-SAFETY-DIST VIOLATION [partial-phrase: $pat]: $hit"
                violations=$((violations + 1))
            done < <(grep -nHE "$pat" "$jsfile" 2>/dev/null || true)
        done
    done < <(find "$dist_dir" -type f -name '*.js' 2>/dev/null | sort)
done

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
Do NOT delete the rule or add a wide word to ALLOW_CONTEXT_RE.

EOF
    exit 1
fi

count=0
for dist_dir in "${DIST_PATHS[@]}"; do
    if [[ -d "$dist_dir" ]]; then
        count=$((count + $(find "$dist_dir" -type f -name '*.js' 2>/dev/null | wc -l | tr -d ' ')))
    fi
done
echo "Phrase-safety dist scan: $count compiled .js file(s) clean across ${#DIST_PATHS[@]} dist tree(s)."
exit 0
