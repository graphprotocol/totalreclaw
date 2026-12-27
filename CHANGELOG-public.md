# TotalReclaw Changelog

> **Note:** This file lists releases promoted to the public registries' stable tags. Active release-candidate work (`@rc` dist-tag on npm, `rcN` on PyPI, etc.) is tracked in the internal release-pipeline tracker, not here.

## @totalreclaw/totalreclaw (OpenClaw plugin) 3.5.1

**If you exported your memories with an earlier version, export again.** It left some memories out.

**What's new since 3.5.0**
- `openclaw totalreclaw export` saves a complete file: every memory with its type, importance, scope, pin and other fields. Forgotten memories are not in it. Keep the JSON file; `--format markdown` gives a copy to read.
- The file is kept until you delete it. It is readable text, not encrypted.
- The export tells you when something is missing.

Full list: [`skill/plugin/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/skill/plugin/CHANGELOG.md).

## TotalReclaw MCP server 3.10.0

**What's new since 3.9.0**
- Export works. Ask "Export my memories" and you get a complete file in `~/.totalreclaw/exports/`, to keep. Ask for Markdown if you want a copy to read.
- The file is kept until you delete it. It is readable text, not encrypted.
- The export tells you when something is missing. If the memory service cannot be read, nothing is exported.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## totalreclaw (Python / Hermes) 2.7.1

**If you keep export files from 2.7.0 or older, copy them somewhere else now.** Those versions delete them after 24 hours.

**What's new since 2.7.0**
- The export is complete: every field of a memory, and forgotten memories are not in it.
- The file is kept until you delete it. It is readable text, not encrypted.
- The export tells you when something is missing.

Full list: [`python/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/python/CHANGELOG.md).

## @totalreclaw/totalreclaw (OpenClaw plugin) 3.5.0 (2026-12-27)

**After the update**
- Memory works in direct chats. A group needs to be allowed by the owner, with `/totalreclaw-groups`.
- Automatic memory uses only the model provider that you chose. It can be off until that provider has a key; `/totalreclaw status` says what to set.
- If you use the plugin and the MCP server on one computer, update both.
- To install it: `openclaw plugins install npm:@totalreclaw/totalreclaw`.

**What's new since 3.4.5**
- Your agent can forget. It removes the memory and its copies, cleans session summaries, and says what is left.
- Passwords, card numbers and other secrets are left out of automatic memory. An explicit save asks you first.
- Saving a memory no longer replaces an older one without notice, and separate facts about one person are no longer called duplicates.
- When the memory service cannot be reached, your agent says so. An unreachable vault no longer looks like an empty one.
- The first download is much smaller: about 115 MB instead of 730 MB, plus the embedding model.
- Memory ids work with the new storage contract.

Full list: [`skill/plugin/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/skill/plugin/CHANGELOG.md).

## TotalReclaw MCP server 3.9.0 (2026-12-27)

**What's new since 3.8.0**
- Forget removes a memory and its copies, cleans session summaries, and says what is left.
- When the memory service cannot be reached, the tools say so. An unreachable vault no longer looks like an empty one.
- A recovery phrase with a typing error is refused at the start, with a clear message.
- Two separate facts about one person are no longer called duplicates.
- Self-hosted mode is not available yet, and the server says so ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).
- Automatic capture of OpenClaw chats works in direct chats. A group needs to be allowed by the owner.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## totalreclaw (Python / Hermes) 2.7.0 (2026-12-27)

**After the update**
- Memory works in direct chats. A group needs to be allowed by the owner, with `/totalreclaw-groups`.
- Automatic memory uses only the model provider that you chose. It can be off until that provider has a key; `totalreclaw_status` says what to set.

**What's new since 2.6.0**
- Forget removes a memory and its copies, cleans session summaries, and says what is left.
- Memories hold calendar dates: "tomorrow" is saved as the date.
- Fewer repeats. Before a new fact replaces an older one, the model checks a second time that both are about the same thing.
- Your agent asks before it changes a pinned memory.
- When the memory service cannot be reached, your agent says so.
- Memory ids work with the new storage contract.

Full list: [`python/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/python/CHANGELOG.md).

## @totalreclaw/core 2.9.0 — library release (npm, PyPI and crates.io, 2026-12-27)

No setup change for you. Core is the shared engine inside the TotalReclaw clients. This release adds the building blocks for forget, for recovery phrase checks and for sealed local files. Random values now come straight from the operating system.

Full list: [`rust/totalreclaw-core/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/rust/totalreclaw-core/CHANGELOG.md).

## Documentation: what the server can learn (2026-12-24)

We corrected our privacy wording. Your memory text is end-to-end encrypted, and the server cannot decrypt it. The search tags are not keyed yet, so many of the words in your memories and searches can be recovered from them, on both the managed and the self-hosted service. Keyed tags are planned for the managed service first. Details: [`docs/SECURITY.md`](https://github.com/graphprotocol/totalreclaw/blob/main/docs/SECURITY.md#what-the-search-tags-reveal).

## TotalReclaw MCP server 3.8.0 (2026-12-16)

**What's new since 3.7.0**
- Memory ids work with the new storage contract. Pin, unpin, retype, set scope, forget and `replaces` now find your memories on both the old and the new contract.
- When the relay rejects a write because the storage contract address changed, the server now reads the new address and sends the write again, once. A running server no longer needs a restart for this.
- The server now tells your agent to forget a memory only when you ask it to forget, delete or remove one.
- For a correction (a new car, a new city), the server now tells your agent to save the new fact with `replaces`, not to forget the old one.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## @totalreclaw/core 2.8.0 — library release (npm, 2026-12-03)

No setup change for you. Core is the shared engine inside the TotalReclaw clients. This release adds the search and fact-id building blocks that the next client releases use: it skips common words such as "the" and "my" when it searches, and it handles memory ids on the new on-chain storage contract. npm only for now.

Full list: [`rust/totalreclaw-core/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/rust/totalreclaw-core/CHANGELOG.md).

## TotalReclaw MCP server 3.7.0 (2026-12-03)

**What's new since 3.6.3**
- Saving a memory no longer replaces an older one without notice. When a new memory matches one you already have, nothing is written, and your agent is told about the match. It can then keep both or update the old memory on purpose.
- Better recall: searches skip common words such as "the" and "my", so the memories that hold the answer come first.
- Passwords, card numbers and other secrets are not saved unless you confirm.
- Pinned memories are marked in recall results and are not replaced automatically.
- A relay read limit now shows as a clear message instead of an empty memory.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## TotalReclaw MCP server 3.6.3 (2026-11-24)

**What's new since 3.6.2**
- Claude Desktop: the one-time tip after pairing ("Make TotalReclaw my main memory.") now also shows when you install TotalReclaw as an extension. In 3.6.2 it could be missing there.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## TotalReclaw MCP server 3.6.2 (2026-11-23)

**What's new since 3.6.1**
- Claude Desktop: after pairing, Claude shows a one-time tip. Claude's own memory is on by default and Claude uses it first. To have Claude use TotalReclaw automatically, say once: "Make TotalReclaw my main memory."
- The monthly write limit shown in status and account comes from your plan on the relay.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## TotalReclaw MCP server 3.6.1 (2026-11-23)

**What's new since 3.6.0**
- No restart after pairing: the memory tools work in the same chat. If a tool still says it is not set up, quit and reopen the app.
- Self-hosted imports now list failed writes as errors instead of counting them as skipped duplicates.

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## @totalreclaw/core 2.7.0 — library release (PyPI and crates.io 2026-11-23, npm 2026-11-24)

No setup change for you. Core is the shared engine inside the TotalReclaw clients. This release powers features in Hermes 2.6.0 and MCP server 3.7.0: protection for pinned memories, a check that keeps a forgotten fact forgotten, a filter for passwords and card numbers, and fewer non-facts saved from chats. It also fixes a crash on accented text near a secret.

Full list: [`rust/totalreclaw-core/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/rust/totalreclaw-core/CHANGELOG.md).

## totalreclaw (Python / Hermes) 2.6.0 (2026-11-23)

**What's new since 2.5.3**
- Pinned memories are protected: auto-extraction can't change or delete one, and pinned memories rank higher in recall. They are also marked, so your agent knows which ones you chose to keep.
- A memory you forget stays forgotten, even when you restate it with extra detail later. Saying "remember it again" lifts the block.
- Passwords, card numbers and other secrets are not saved unless you confirm. The confirmation only works for the exact text you were asked about.
- Fewer duplicate memories: every save path now checks for near-duplicates first, and fragments such as "these days?" are no longer stored as facts.
- A used-up monthly write allowance is no longer silent. Facts that could not be written are kept and retried, and the session summary is not lost.
- Hermes shows the right limits for your plan, and a batch that partly fails keeps the facts it did store.

Full list: [`python/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/python/CHANGELOG.md).

## TotalReclaw MCP server 3.6.0 (2026-11-18)

**What's in 3.6.0**
- Setup through `totalreclaw_pair`: the link stays valid for about 10 minutes, and the phrase never passes through the chat or a config file.
- Pairing never silently replaces an account that other TotalReclaw apps on the computer share. Replacing it needs your confirmation on the setup page, and the old file is kept as a backup.
- Pairing works on Node 26.
- Recall returns 16 memories by default and downloads less data on large vaults.
- Supports the MCP protocol 2026-07-28 as well as 2025-11-25.
- Clear messages at the monthly limit, and a server that starts (and explains why) when it finds credentials it can't use.
- Requires Node.js 20 or later (the extension uses the Node built into Claude Desktop).

Full list: [`mcp/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/mcp/CHANGELOG.md).

## @totalreclaw/core 2.6.1 — library release (PyPI, 2026-11-02)

No setup change for you. Core's PyPI wheels now work on Python 3.10 and later. Before, on Python 3.13 and 3.14, pip needed a Rust and C toolchain to install it.

Full list: [`rust/totalreclaw-core/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/rust/totalreclaw-core/CHANGELOG.md).

## totalreclaw (Python / Hermes) 2.5.3 — patch release (2026-11-02)

**What's new since 2.5.2**
- Works with Hermes 0.22: TotalReclaw's tools load, `hermes chat` keeps working after install, and session summaries are written again.
- TotalReclaw now runs next to Hermes' built-in memory. New and edited built-in memory entries are copied into TotalReclaw.
- Semantic search works in the Python client. It was returning weaker matches before.
- You don't choose the extraction model. TotalReclaw tries a list of tested models and you can change it in chat.
- Pairing is more reliable: a new account made with "Generate new" works, and Hermes keeps TotalReclaw on for the turn right after pairing.
- Recall before each turn is fast enough for Hermes again.
- To update, ask the agent to update TotalReclaw. It tells you to send `/restart`.

Full list: [`python/CHANGELOG.md`](https://github.com/graphprotocol/totalreclaw/blob/main/python/CHANGELOG.md).

## totalreclaw (Python / Hermes) 2.5.2 — patch release (2026-09-26)

- **Fixed: relay read denials are no longer silent** ([#662](https://github.com/p-diogo/totalreclaw/issues/662)). When the relay refused memory reads (a monthly read-quota denial or a rate limit), Hermes used to treat it as "no memories", so recall quietly returned nothing, and every recall kept re-sending queries into the denial. Hermes now tells you that memory lookups are paused and why. It stops a recall at the first denied query, pauses reads until the relay's retry time (re-checking every 15 minutes), and says once when lookups work again. Writes are unaffected. `totalreclaw_export` no longer returns a silent partial export on relay errors. Relay side, shipped the same day: reads are now counted rather than capped (observe-only), and wallet addresses are normalized, so one wallet can no longer end up with split quota rows.

## totalreclaw (Python / Hermes) 2.5.1 — patch release (2026-09-16)

- **Fixed: the Hermes memory-provider sidecar is now a full self-healing plugin file** instead of a bare 3-line re-export stub ([#638](https://github.com/p-diogo/totalreclaw/issues/638)). The old stub silently killed the plugin whenever Hermes regenerated its managed Python runtime (the recreated venv lost the pip-installed `totalreclaw` package and the plugin vanished with **no error anywhere** — no tools, no hooks, no memory provider). The new sidecar attempts one bounded reinstall into the running interpreter's venv on `ImportError`; failing that it loads in DEGRADED mode registering a `totalreclaw_status` tool that reports the missing package and the exact fix command. Boxes already carrying the old stub heal with `totalreclaw hermes install-memory-provider --force` or a re-pair; credentials and vault data are never affected. Validated live end-to-end on a production bot: install without shadow-version drift, sidecar relaid, account restored without re-pairing (739 memories intact), explicit + autonomous fact storage (739 → 746), and a `totalreclaw_recall` round-trip quoting vault entries with fact IDs.
- **SKILL.md: `session_search` framed as a fallback only** ([#637](https://github.com/p-diogo/totalreclaw/pull/637)) — Hermes' host-level `session_search` tool reads local session transcripts with limited retention; it must never substitute for vault recall.
- **Pinned `transformers>=4.40,<5`** — transformers 5.x resolves on newer Pythons and breaks the Harrier embedder's model load (rope-handling change inside `transformers.modeling_rope_utils`). Pre-existing unpinned range; the ceiling restores the long-tested 4.x path.

## @totalreclaw/totalreclaw (OpenClaw plugin) 3.4.5 — patch release (2026-09-06)

- **Fixed: `tr remember` / `tr forget` in human mode reported failure for operations that had already succeeded on-chain** ([#639](https://github.com/p-diogo/totalreclaw/issues/639)). Both human-mode success logs printed an undefined variable — `result.txHash`, where the batch-submit result in scope is named `submitResult` — so once the UserOp had landed, the log line itself threw `ReferenceError: result is not defined` and the surrounding catch reported `remember failed` for a write that was in fact committed on-chain. The invited consequence is the double-store: believing the first attempt failed, a user or agent would run it again. The `--json` path (agent callers) was never affected; only the human-readable log lied. The fix is two tokens. This release also adds static regression assertions covering human-mode output and an ungated `npm run typecheck` handle — the package build runs `tsc --noCheck` (transpile-only), which is exactly why this class shipped.

## Option E Phase 2 — `derived-bundle-v1` credential bundle (2026-08-16)

One coordinated release train across three packages, published in strict order (core → Python → MCP) because every client consumes the same derivation through WASM or PyO3.

**What it changes for users:** an agent host can now hold a *derived credential bundle* — the four vault keys plus a signing key — instead of your BIP-39 recovery phrase. Existing Hermes installs migrate to one transparently on the next plugin load, with no re-pairing.

**What it does not change** (stated deliberately, because this is easy to over-read):

1. Phase 2 removes the recovery phrase from agent hosts. It does **not** improve memory confidentiality at a compromised host — the encryption key still materialises in RAM on every recall, and ciphertext is public on the Gnosis subgraph.
2. Until Phase 3, the provisioned signing key carries full Smart Account owner authority and is **not revocable**. Treat a leaked bundle as you would a leaked phrase, minus its portability.
3. Your recovery phrase remains your root and your only recovery path. After migration it no longer exists on that machine.

### @totalreclaw/core 2.6.0 / `totalreclaw-core` 2.6.0 (npm + PyPI + crates.io)

All three artifacts published from one commit — a version skew between the WASM and PyO3 halves would let a TypeScript client and a Python client disagree about bundle serialisation, which is the bug class the cross-language parity fixture exists to prevent.

- **`derived-bundle-v1` derivation + bindings** (#587). New `bundle` module: `derive_bundle_from_mnemonic`, `parse_bundle_v1`, `validate_bundle_v1`. A *composition*, not new cryptography — the vault keys are byte-identical to the existing mnemonic-derived ones, which is what entitles this to a minor bump. Parsing rejects loudly (never silently downgrades) on unknown `version`/`schema`, malformed hex, unknown `signing.kind`, or an address that doesn't match its private key.
- **Canonical f16 embedding codec** (#543). Cross-client embedding payload format hoisted into core, with a universal decoder that reads canonical, legacy TS JSON, and legacy f32 binary. Fixes mixed-client vaults silently degrading foreign-format facts to word-index matching.

### totalreclaw (Python / Hermes) 2.5.0 (PyPI)

- **Configure from a bundle, or migrate to one automatically.** `TotalReclaw.from_bundle()` constructs a client whose process never holds a mnemonic; `hermes/auto_migrate.py` performs a transparent, idempotent, lock-guarded local migration on plugin load. `credentials.json.bak` is retained this release as the recovery path — opt out with `TOTALRECLAW_NO_AUTO_MIGRATE`.
- **Requires `totalreclaw-core>=2.6.0`** (raised from `>=2.5.5`). A hard floor: the bundle path delegates entirely to core with no feature-detection, and the migration's error handling is deliberately silent so plugin load can never break — so an older core would have made the migration quietly never happen.
- **Fixed: migration silently no-opped inside a running event loop** (#628). A hand-rolled nested-loop fallback raised from inside an `except` clause and escaped to a blanket handler that logs at debug level. Affected the oldest install shape (a plaintext `credentials.json` with no cached account address). Found by the staging E2E, not by unit tests — every existing fixture cached the address and so never reached the broken branch.

### @totalreclaw/mcp-server 3.5.0 (npm)

- **Second client to support bundles** (#618). `credentials.json` `version: 2` is detected alongside the legacy shape; an unrecognised `version` is a loud startup error, never a silent downgrade. No OS-keychain unwrap and no external-secret-manager transport yet — both remain Hermes-only.
- **Canonical f16 embedding writes** now active, as an automatic consequence of the core floor bump — smaller payloads, and the cross-client canonical form. Reads were already universal in both directions, so no migration is implied for existing facts.
- **Fixed:** `import_from`'s tool description advertised a `memoclaw` source the enum never accepted (#578).

**Validation.** Cross-client parity was proven on a single staging vault in all four directions, each hop decrypting the other client's ciphertext: Hermes(bundle)→MCP(phrase), MCP(phrase)→Hermes(bundle), Hermes(phrase)→MCP(bundle), MCP(bundle)→Hermes(phrase). Migration was verified non-destructive on a real non-empty vault — same Smart Account, pre-migration facts decrypting byte-identically from a cold process holding no mnemonic.

## @totalreclaw/totalreclaw (OpenClaw plugin) 3.4.1 — ClawHub retired, npm is the only channel (2026-07-30)

3.4.1 is content-identical to 3.4.0; only the version string differs. It exists because ClawHub had reserved the `3.4.0` number.

- **ClawHub retired.** The plugin ships to **npm only** from now on. A registry-side defect — duplicate `skills` rows for one slug make every slug-scoped `.unique()` lookup throw ([openclaw/clawhub#3212](https://github.com/openclaw/clawhub/issues/3212)) — left publishes permanently invisible: `clawhub publish` returns OK with a release id, the listing never advances past `3.3.13`, and `scan` / `delete` / `hide` all fail. 3.4.0 and 3.4.1 both published into that void, so the channel was retired rather than kept as a stale mirror.
- **Install is `openclaw plugins install @totalreclaw/totalreclaw`.** Do **not** run `openclaw skills install totalreclaw` — the bare `totalreclaw` slug on ClawHub is ambiguous with an unaffiliated third-party copy, so that command can install someone else's package. The npm tarball ships TotalReclaw's own `SKILL.md` + `skill.json`.

## @totalreclaw/totalreclaw (OpenClaw plugin) 3.3.12 / 3.3.13 — Stable promote (2026-07-06 / 2026-07-15)

The `rc.20 → rc.23` stabilization arc that restored a working fresh-user onboarding path, plus the publish-pipeline fix that finally landed the stable line on npm.

### 3.3.12 — stabilization arc (2026-07-06)

- **Onboarding CLI restored.** `openclaw totalreclaw <sub>` had thrown `ReferenceError: tr is not defined` on every RC since the native rewrite — fresh users had no onboarding path. The `registerCli` `tr`-scope is now wired correctly. (#452)
- **Native install slot-selection + chain verbatim.** The plugin no longer writes `plugins.slots.memory` (OpenClaw's native install owns the slot; `openclaw plugins enable totalreclaw` is the idempotent bind), `chain_id` is consumed verbatim from billing, and the trajectory poller lifecycle is hardened. (#446)
- **DataEdge → calldata.** The relay-reported DataEdge address is threaded into the WASM calldata encoders so managed writes hit the correct (staging vs production) contract — sibling of MCP #439 and the chain_id fix. (#462, #465; closes #460)

### 3.3.13 — stable promote (2026-07-15)

- **Fresh-user pairing fixed (the 502).** The bundled SKILL.md had the agent mint pair sessions via the `tr pair` CLI, whose subprocess OpenClaw kills after ~30s — the pair WebSocket dropped and the browser's phrase submit failed with a 502 (`gateway_disconnected`). Pairing now goes through the plugin's in-process `/pair/init` HTTP route (the WebSocket lives in the gateway process and survives the full pairing window). Validated live on a fresh install and guarded going forward by the mandatory S-PAIR-FRESH fresh-user pairing E2E on every plugin RC. (#507)
- **npm stable-promote unblocked.** 3.3.12 had reached ClawHub but the npm promote was blocked on Trusted Publisher registration; publishing is consolidated behind a single Trusted Publisher (#509) with the `sync-version` + npm@11 fixes (#497), so the stable line now publishes to npm.
- **Digest-recompile coalescing.** Digest recompiles are skipped when the claim set is unchanged — a perf/quota fix on the hot write path. (#499; closes #455)
- **Reinstall-robust install flow** documented (enable-slot bind + orphan-package cleanup; `--force` is never the fix). (#507)

See `skill/plugin/CHANGELOG.md` for detail.

## @totalreclaw/core / totalreclaw-core 2.5.6 — Stable release (2026-07-10)

- **`./web` browser WASM subpath export.** Core now publishes a `--target web` WASM build under a `./web` subpath, so browser-bundle consumers (the vault SPA and other pure-browser integrations) import core's WASM without a Node polyfill. (#501; closes #500)
- **Publishing hardened.** Publish CI is pinned to npm@11 (npm 12.0.0 breaks `--provenance` / tokenless-OIDC PUT) (#494), and a built-wheel surface check enforces pyfunction↔registration parity so the PyO3 binding surface can't silently drift. (#504; closes #503)
- **Additive import-segmentation exports.** Also carries the additive WASM exports from the #368 import-segmentation hoist (`segmentSessions`, the flat per-turn `parseGemini` view) — non-breaking for existing importers. (#466)

See `rust/totalreclaw-core/CHANGELOG.md` for detail.

## @totalreclaw/mcp-server 3.4.0 — Stable release (2026-07-09)

MCP server minor. **Fix:** managed-service writes now consume the relay's billing `chain_id` + `data_edge_address` verbatim (#439) — previously every managed write fell through to a retired default chain + the production DataEdge, breaking staging testability and client-consistency; staging write→read E2E validated. **Restructure:** unified data-driven tool-dispatch table + shared `ToolContext`; `memory_id` is now the canonical id param (`fact_id` kept as alias). **Removed:** the long-deprecated, non-functional `totalreclaw_migrate` tool (minor, not major — no working call site lost it). See `mcp/CHANGELOG.md` for detail.

## totalreclaw 2.4.6 — Stable promote (2026-07-08)

Hermes client stable (Python `totalreclaw` 2.4.5 → 2.4.6): session-isolation + import-fidelity + provenance cycle.

- **Per-conversation session isolation.** Parallel conversations / messenger topics each get their own buffer + turn counter + session id, so each mints its own Crystal instead of one mixed blob. (#441)
- **Idle Crystal sweep.** A topic idle past `TOTALRECLAW_SESSION_IDLE_MINUTES` (default 60) crystallizes on another topic's turn — Crystals mint even when the host's session-reset watcher is disarmed. (#443)
- **Write-side `session_id` stamp.** The active conversation's `session_id` is stamped into `metadata.session_id` on both atomic facts and the session-end Crystal, enabling the SPA to group memories by real conversation. (#463)
- **Agent-instance provenance.** `agent_name` (env `TOTALRECLAW_AGENT_NAME`) rides the encrypted inner blob so recall/export render "John (Hermes)". (#473, #317)
- **ChatGPT import line.** Conversations become import sessions (#430) with byte-capped batching + halve-on-sim-revert + 240s receipt wait (#461), hashed disclosure tokens + orphan reaping + accounting (#468), an import fix wave (deploy-state/receipt, re-import registry, provider label) (#454), and ledger hardening (#470, #480).
- **Update-available notice.** The relay serves `features.latest_stable_python`; the client nudges once/24h when a newer stable exists (kill-switch `TOTALRECLAW_DISABLE_UPDATE_NOTICE=1`). (#442)

Full client detail: `python/CHANGELOG.md` → `[2.4.6]`.

## Code-health consolidation — desloppify arc (2026-07-07 / 2026-07-08)

Repo-wide code-health sweep that landed alongside the 2.4.6 / mcp 3.4.0 / 3.3.12 releases — dead-code removal, restructure behind stable adapters, and test activation across every surface. No user-facing behavior change by design.

- **rust / mcp / client / server** — dead-code removal and ~33 never-running tests activated across the shared crates and self-hosted surfaces; the mcp dispatch-table restructure is detailed in the mcp 3.4.0 entry above. (#475)
- **skill/plugin** — `index.ts` carved into 15 domain modules (env reads centralized in `config.ts`/`entry.ts`; `tr-cli` moved to `cli/`). (#476)
- **app (Keeper)** — type-safety hardening + decrypt-path tests for the vault SPA. (#477)
- **python** — behavior fixes (ledger/accounting, consent-token handling) and the `imports/` package split (import tools separated from `tools.py`; old paths shim-aliased). (#478, #482)

Net: dead code removed, surfaces restructured behind stable adapters, and the test suite grew by ~200 tests.

## totalreclaw 2.4.4 — Stable promote (2026-06-06)

Hermes client stable line (Python `totalreclaw` 2.3.1 → 2.4.4). This cycle focused on the Hermes integration and the managed service's move to a single chain. (OpenClaw plugin + MCP server are unchanged this cycle.)

### `totalreclaw` (Python client + Hermes plugin) → 2.4.4

- **Chain-aware client.** The client now reads its chain + DataEdge contract from the relay's billing response and writes to whatever the relay reports — so the managed service's single-chain Gnosis migration shipped with **zero client release**. (#293, #299)
- **Hermes setup hardened (pre-stable QA).** Install now verifies the runtime version actually matches the requested pin — catching a venv-shadowing trap that silently ran old code — re-instates the built-in-memory disable step, and clarifies restart behaviour per surface (gateway vs standalone `hermes chat`). (#370, #371, #379)
- **Forget is now durable on-chain.** A subgraph decoder bug meant a delete only took effect in the relay's hot view, never on the indexed ledger — fixed; tombstones now flip `isActive=false`. (#374)
- **Extraction reliability.** Auto-extraction retries with the flagship model when the cheap extraction model returns empty, so memory capture no longer silently drops a turn's facts. (#376)
- **Chain-agnostic copy.** Tier / upgrade / status messaging no longer names the underlying chain — `totalreclaw_status` is the single source for tier + quota. (#373)
- **Also:** memory-provider sidecar (Path B), smart imports (ChatGPT / Claude / Gemini), Gnosis batched UserOps, `retype` / `set_scope` tools. (#234, #274, #267)

Full client detail: `python/CHANGELOG.md` → `[2.4.4]`.

### Managed-service infrastructure (this cycle)

- **Single-chain Gnosis.** Both Free and Pro tiers now run on Gnosis mainnet (chain 100); the legacy Free → Base Sepolia routing was retired. This closes the data-loss-on-upgrade risk — a Free→Pro upgrade no longer strands a user's vault on a different chain. (ops-1)
- **Staging on-chain isolation.** Staging writes to its own DataEdge contract + dedicated subgraph, isolated from production data. (ops-5 / ops-6)
- **`@totalreclaw/core` / `totalreclaw-core` 2.5.0.** Chain/environment-aware DataEdge encoding (the client passes the relay-reported DataEdge instead of a hardcoded address). Published to npm + PyPI + crates.io.
- **Subgraph `decay_score` decoder fix.** The indexer now parses the real on-chain decay score (was stubbed to a constant), so delete/decay reflect on-chain. Staging deployed; production redeploy follows the stable promote.

## 3.3.1 / 2.3.1 / mcp-server 3.2.1 — Stable promote (2026-04-27)

Consolidated stable line covering plugin 3.2.0 → 3.3.1, Python client 2.2.1 → 2.3.1, MCP server 3.2.0 → 3.2.1. Highlights from the rc.1 → rc.27 line:

### `@totalreclaw/totalreclaw` (OpenClaw plugin) → 3.3.1

- **URL-driven install flow.** The canonical install path is now a single chat message with the setup-guide URL — the agent fetches it, runs the install commands, and walks the user through browser-based account setup. No terminal commands required for the user. (rc.1, rc.18)
- **Lazy CDN embedder.** The MiniLM ONNX model now loads from CDN on first use rather than being bundled in the plugin tarball — install footprint shrinks from ~210 MB to under 5 MB, and the model is fetched + cached locally on the first real conversation. Closes the rc.21 OOM ship-stoppers. (rc.22)
- **Reranker hoist to `@totalreclaw/core::reranker`.** Tier 1 source-weighted reranker logic moved out of the plugin and into the Rust core (with WASM bindings). All clients now share a single byte-identical implementation. (rc.22)
- **`confirm_indexed` read-after-write primitive.** New core primitive lets clients confirm an on-chain write is indexed by the subgraph before continuing. Closes a class of race conditions where recall ran before the write was visible. (rc.22)
- **Phrase-safety CI guard.** New CI check forbids any code path that emits recovery-phrase material on stdout/stderr from agent-callable contexts. (rc.22)
- **rc.18 dist-tag promote bug fix.** Earlier RCs published under wrong dist-tags; rc.18 + rc.19 fixes ensure stable promote actually moves the `latest` pointer. (rc.18, rc.19)
- **Topology-agnostic restart instructions.** Setup guides now use `<your-container-name>` placeholders instead of hardcoded `tr-openclaw` references; works for any Docker / managed-service topology. (rc.19)
- **Recall miss fix for short queries.** Short queries (1-2 tokens) were under-recalling due to over-aggressive cosine threshold. Threshold now adapts to query length. (rc.18 follow-up)
- **`pin_status` preservation across retype / set_scope.** Pin state now correctly survives type or scope changes. (rc.18 follow-up)

### `totalreclaw` (Python client + Hermes plugin) → 2.3.1

- **`hermes plugins install p-diogo/totalreclaw-hermes`** is now the canonical Hermes plugin install path, alongside `pip install totalreclaw` for the Python tool implementations into Hermes' venv. (rc.16+)
- **Auto-disable Hermes built-in memory.** The TotalReclaw setup flow now calls `hermes tools disable memory` on install — running both Hermes' built-in `memory` tool AND TotalReclaw simultaneously creates a silent intent-stealing bug where memories land in `MEMORY.md` instead of TotalReclaw's encrypted vault. Documented as unsupported. Companion path B: tool-description bias steers the LLM toward `totalreclaw_remember` even when the built-in tool can't be disabled. (rc.25, rc.26)
- **Retype + set_scope on-chain operations.** Hermes now supports natural-language retype ("that's actually a directive, not a preference") and set_scope ("file that under work") via on-chain UserOps. Tool parity with the OpenClaw plugin. (rc.23)
- **F2 same-provider cheap-model selection.** Auto-extraction now resolves a cheap model from the SAME provider as the user's main agent (previously could spin up an unrelated provider's model and fail on missing key). (rc.24)
- **Pair AttributeError + venv install path fixes.** Closes #151 + #152 — the install/setup path now resolves correctly under Hermes-supervised venvs. (rc.10)
- **Pending-queue drain accepts EOA OR SA owner-key.** Auto-extract drains correctly across mixed key states. (rc.26)
- **Persist + drain auto-extract on interpreter-shutdown race.** Pending facts now survive a shutdown mid-extract. (rc.20)
- **Graceful fallback when core wheel lacks `confirm_indexed` bindings.** Hermes degrades to write-and-hope rather than crashing on older wheels. (rc.20)

### `@totalreclaw/mcp-server` (Claude Desktop / Cursor / Windsurf / IronClaw) → 3.2.1

- **[SECURITY] Removed `totalreclaw_setup` tool.** This tool generated a recovery phrase and returned it via MCP tool-output JSON, which crossed the LLM context. Phrase-safety violation. The MCP server now has no phrase-touching tool surface; users source phrases from another client's `~/.totalreclaw/credentials.json`, the OpenClaw / Hermes browser account-setup flow, or an offline BIP-39 generator. (3.2.1)

### Cross-cutting

- **Terminology normalization.** User-facing prose, agent-verbatim messages, and tool descriptions now consistently say "set up your TotalReclaw account" / "account setup" instead of mixing "pair", "pairing", "QR-pair", and "setup". The technical tool name `totalreclaw_pair` is unchanged for backward compatibility — it remains the canonical agent-facilitated account-setup tool. API endpoints (`/pair/p/...`, `/pair/session/open`) and code identifiers are unchanged.
- **Hermes `hermes chat -q` setup caveat documented.** One-shot `hermes chat -q "..."` invocations cannot complete account setup because the process exits before the browser handshake — the WebSocket dies and the browser POST returns 404. The Hermes setup guide now documents this explicitly with daemon-mode + standalone-CLI workarounds. Daily operations (chat-q, --resume) work normally once the account is set up. Tracked at #170.

### Known carry-overs

- The `~/.totalreclaw/credentials.json` schema is unchanged across this stable line. Existing vaults decrypt transparently.
- Plugin 3.3.1 + Hermes 2.3.1 require core 2.1.1+ (bundled as a dependency).
- ZeroClaw (Rust crate) is unchanged at 2.0.0; v2.1+ retry is on the roadmap once `confirm_indexed` bindings stabilize.

---

## rc.19 — Setup-agnostic instructions (2026-04-25)

- **Fix:** setup instructions agnostic to container names. Both shipped SKILL.md files (`skill/plugin/SKILL.md`, `python/src/totalreclaw/hermes/SKILL.md`) and both user-facing guides (`docs/guides/openclaw-setup.md`, `docs/guides/hermes-setup.md`) replaced 12 hardcoded `docker restart tr-openclaw` / `docker restart tr-hermes` literals with topology-agnostic `docker restart <your-container-name>` placeholders + a three-pattern fork (native / Docker self-host / managed service) so users whose container is not named `tr-*` get correct instructions.
- **Add:** "Managed OpenClaw service" and "Managed Hermes service" subsections in both user guides documenting the no-terminal install path (web-UI plugin install + service-restart control). Both shipped SKILL.md files gained a managed-service fallback branch: if the agent's shell can't run `openclaw plugins install` / `hermes plugins install` / `pip install` (ENOENT, command not found, not authorized), it tells the user to install via the service's plugins UI and reply `done` instead of looping.
- Bug-fix only — no API changes, no install-command changes, no version bumps. Resolves the rc.18 audit at `docs/notes/AUDIT-tr-setup-agnostic-2026-04-25.md` (commit `705ac21`, internal repo).

## Wave 1 -- v1 Stabilization (2026-04-19)

Post-v1-launch stabilization wave. The v1 taxonomy (shipped 2026-04-18 in core 2.0.0 and the matching client set) revealed a cluster of UX and protocol gaps once real users started onboarding. Wave 1 closes that cluster across core, MCP, OpenClaw plugin, and the Python client.

### `@totalreclaw/core` (Rust + WASM + PyO3)

- **2.1.0** -- Tier 2 hoist: `VALID_MEMORY_TYPES`, `TYPE_TO_CATEGORY`, `isValidMemoryType` now exported from Rust core with WASM + PyO3 bindings. Single source of truth for the v1 taxonomy across all 5 client implementations.
- **2.1.1** -- Additive `pin_status` field on `MemoryClaimV1` + new `PinStatus` enum. Unified `is_pinned_json` now detects pin on both v0 and v1.1 claims. Ships spec v1.1 addendum (see `docs/specs/totalreclaw/memory-taxonomy-v1.md`). Fully backward compatible.

### `@totalreclaw/mcp-server` (Claude Desktop / Cursor / Windsurf)

- **3.1.0** -- Wires Phase 2 contradiction detection via core WASM (no more TS-side re-implementation). Adds pin-on-tombstone recovery so `totalreclaw_pin` works against entries that were already superseded.
- **3.2.0** -- `totalreclaw_pin` and `totalreclaw_unpin` now emit v1 blobs with `pin_status` (protobuf v=4). Pin state is on-chain, portable, and survives re-indexing.

### `@totalreclaw/totalreclaw` (OpenClaw plugin)

- **3.0.5** -- OpenClaw scanner false-positive fix: reword `billing fetch` to `billing lookup` in JSDoc; no behavior change. Adds a `scanner-sim` CI check to prevent regressions.
- **3.0.6** -- `consolidation.ts` now delegates to the Rust core via WASM. Removes the last TS-side dedup duplication.
- **3.0.7 / 3.0.8** -- Not published standalone; folded into 3.1.0. Isolated billing-cache reads and consolidated `fs.read*` helpers to clear two additional scanner warnings.
- **3.1.0** (npm `latest` -- the version users install) -- 4-bug stabilization wave:
  - Bug #1: schema dedup fix (v1 canonical claims de-duplicated correctly before store).
  - Bug #3: digest stub filter (digest-only placeholder facts no longer leak into recall).
  - Bug #4: auto-bootstrap credentials on first run via a `prependContext` banner (with LLM-leak caveat disclosed in setup guides).
  - Consolidation of 3.0.6 / 3.0.7 / 3.0.8 refactors into one release.

### `totalreclaw` (Python client + Hermes)

- **2.0.2** -- Stabilization wave: event-loop lifecycle fix (Hermes `Event loop is closed` on status/export), `totalreclaw_export` return value, session_id restoration, Pro-tier `chain_id` auto-detect.
- **2.1.0** -- Hermes Phase A parity: upgrade flow, session-end debrief, Mem0 import adapter.
- **2.2.0** -- Gap 3 closed: `remember_batch` UserOp batching. A 15-fact extraction batch drops from ~60s to ~8s on-chain.
- **2.2.1** -- Lifecycle `auto_extract` now routes through `remember_batch` by default; extraction latency benefit now applies to the hot path, not just explicit batches.

### Infrastructure

- New public guide: [`docs/guides/release-process.md`](docs/guides/release-process.md) documenting the RC / promote flow.
- All `publish-*.yml` workflows now accept `release-type: stable | rc` + `rc-number` inputs.
- New `promote-rc.yml` workflow for promoting a validated RC to stable.

### Known issues

- **Plugin 3.1.0 auto-bootstrap UX flaw**: the recovery phrase is surfaced to the user via an LLM-rendered banner. This has a theoretical leak risk and the LLM may silently omit the banner. Plugin 3.2.0 (in flight) replaces this with a CLI onboarding wizard. If you install 3.1.0 and don't see the recovery phrase in your first session, run `totalreclaw_status` to print it directly.
- **Plugin tarballs bundled with older core**: 3.0.x bundled core 2.0.0; 3.1.0 may bundle 2.0.0 or 2.1.0 depending on the refresh state at install time. If `pin_status` isn't working on a fresh install, force-refresh the plugin. A 3.1.1 patch is planned to pin `^2.1.1` as the minimum core dep.
- **`totalreclaw-memory@2.0.1` (Rust crate, crates.io) deferred**: the publish was attempted but blocked at the cargo dry-run sanity check. ZeroClaw users can continue with 2.0.0 -- no functional regression. Publish retry is on the Wave 2 list.

## plugin v3.0.5 (April 2026)
- Fix OpenClaw scanner false-positive from JSDoc "fetch" wording in `config.ts`. No behavior change.
- Added `scanner-sim` CI check to prevent regressions.

## v1.0-beta (March 2026) -- Private Beta
- End-to-end encrypted memory vault for AI agents (AES-256-GCM, HKDF key derivation)
- Dual-chain storage: Free tier on Base Sepolia testnet, Pro tier on Gnosis mainnet
- Stripe billing integration ($5/month Pro tier, 500 free memories/month)
- OpenClaw plugin with automatic memory extraction via lifecycle hooks
- MCP server for Claude Desktop, Cursor, and other MCP-compatible agents
- NanoClaw integration with automatic hooks and CLAUDE.md sync
- IronClaw support via MCP server (routine-based extraction)
- Import adapters: Mem0, ChatGPT, Claude, MCP Memory Server
- Testnet-to-mainnet migration tool (`totalreclaw_migrate`)
- Harrier-OSS-v1-270M embedding model (640d, ~164MB)
- BM25 + Cosine + RRF fusion reranking with dynamic candidate pool sizing
- Store-time near-duplicate dedup (cosine) and LLM-guided dedup (Pro)
- Client batching: multiple facts per UserOp via ERC-4337 executeBatch
- 9/9 E2E integration test journeys passing

## v0.2.0 (March 2026)
- End-to-end encrypted memory vault for AI agents
- OpenClaw skill with automatic memory extraction via lifecycle hooks
- MCP server for Claude Desktop, Cursor, and other MCP-compatible agents
- Stripe billing integration
- On-chain storage via Gnosis Chain with Pimlico gas sponsorship
- 78/78 E2E integration test assertions passing
- Free tier: 500 memories/month, unlimited reads

## v0.1.0 (February 2026) -- PoC
- Initial proof of concept
- AES-256-GCM encryption with blind-index search
- LSH-based fuzzy matching (98.1% Recall@8)
- BM25 + Cosine + RRF fusion reranking
