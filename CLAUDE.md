# TotalReclaw - Project Guide

## Project Overview

**TotalReclaw** is an end-to-end encrypted memory vault for AI agents -- the "password manager for AI memory."

### Core Value Proposition
1. **Encrypted** -- End-to-end encrypted (XChaCha20-Poly1305). Server never sees plaintext.
2. **Portable** -- One-click plain-text export. No vendor lock-in.
3. **Universal** -- Works across OpenClaw, Claude Desktop, any MCP-compatible agent.

### Target Users
- Non-technical hosted OpenClaw users (memory locked to Railway/Vercel)
- Power users with multiple AI agents (fragmented memory across tools)

---

## Architecture (v0.3)

Two storage modes: **Managed Service** (default -- on-chain via The Graph, accessed through relay) and **Self-Hosted** (PostgreSQL backend you run yourself). The client-side E2EE pipeline is identical for both.

Managed Service chain routing (**single-chain Gnosis — ops-1 shipped 2026-06-05, `totalreclaw-internal#283` closed**):

- **Single-chain Gnosis is LIVE.** Both tiers run on **Gnosis mainnet (chain 100)**. Env: `PIMLICO_CHAIN_ID=100` (free) and `PRO_PIMLICO_CHAIN_ID=100` (pro) on both `totalreclaw` (staging) and `totalreclaw-production`. The legacy Free → Base Sepolia (84532) routing was retired in ops-1.
- **Why single-chain:** the real cost unit is **Pimlico UserOps (chain-independent) — we don't pay gas directly** — so there's no economic reason to keep free on a testnet; and, decisively, a free→pro upgrade must not strand data. With both tiers on the same chain + DataEdge + subgraph, an upgrade is a pure `tier='pro'` flag flip with zero data migration. Verified live: a free registration's `GET /v1/billing/status` returns `chain_id: 100`.
- **Clients are chain-aware via billing.** The relay returns authoritative `chain_id` + `data_edge_address` in `/v1/billing/status` (sourced from the per-tier chain-router); chain-aware clients consume them verbatim. The OpenClaw plugin accepts only the chain ids it has an RPC for (100 and 84532), so a move to a new chain needs a plugin release.

Smart Account addresses are deterministic (CREATE2) and byte-equal across chains. **Production** DataEdge = `0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca` (both tiers), indexed by the `total-reclaw-gnosis` subgraph. **Staging is on-chain isolated** (shipped) and, since 2026-12-03, runs DataEdge **V2** at `0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6` (the retired V1 staging DataEdge was `0xE7a4D2677B686e13775Ba9092631089e35F0BB91`), indexed by the dedicated `total-reclaw-gnosis-staging` subgraph, so staging writes never touch production data. **Production still uses V1** (the V2 address `0x774D337E68D327545190e0B0f16FE6F495C314fa` is deployed but not switched; see `docs/guides/deployment.md` §6.1). See `totalreclaw-internal/docs/specs/ops/staging-chain-isolation.md`.

**On-chain footprint — what of ours is actually deployed (contract set verified 2026-10-15; V1/V2 split as of 2026-12-03):** exactly ONE TotalReclaw-owned contract family is **in use**: `EventfulDataEdge` (V1 on production, V2 on staging), at the addresses above. `TotalReclawPaymaster` **is deployed but inert** at `0xd10Be4669c739C3315616f7E6a2D7Dbd7033e7aD` on both Gnosis (2026-03-18) and Base Sepolia (2026-03-20) — zero transactions, zero internal calls, zero balance/EntryPoint deposit; gas sponsorship goes through **Pimlico's** paymaster, not ours. Its source and `SessionKeyModule` (superseded by `TotalReclawAccount`, never deployed) were removed from the repo; both are recorded in `contracts/deployed-addresses.json` → `historical` / git history. The only other contract in `contracts/` is `TotalReclawAccount` (`contracts/account/`, Option E Phase 3 revocable session-key signing — merged via #636, not yet deployed; Phase 3 un-parked 2026-09-27, needs an audit before deploy). User Smart Accounts are third-party infrastructure (eth-infinitism `SimpleAccount` proxies from the canonical factory + the v0.7 EntryPoint singleton `0x0000000071727De22E5E9d8BAf0edAc6f37da032`). The subgraph YAMLs (`subgraph/subgraph-gnosis-*.yaml`) record what each subgraph is built to index; both build V2 only (`docs/guides/deployment.md` §6), so the mainnet manifest names the V2 address that production has not switched to.

```
+-------------------------------------------------------------------------+
|                           CLIENT (OpenClaw Skill)                       |
+-------------------------------------------------------------------------+
|  +--------------+  +--------------+  +--------------+  +-------------+ |
|  | Fact Extract |->|   Encrypt    |->| Generate LSH |->| Blind Index | |
|  |    (LLM)     |  | (XChaCha20) |  |   Buckets    |  |  (SHA-256)  | |
|  +--------------+  +--------------+  +--------------+  +-------------+ |
|                              |                                          |
|                              v                                          |
|                    JSON over HTTP                                       |
+-------------------------------------------------------------------------+
                               |
              +----------------+----------------+
              v                                 v
+-------------------------------+  +-------------------------------+
|   MANAGED SERVICE (default)   |  |   SELF-HOSTED (alternative)   |
+-------------------------------+  +-------------------------------+
|  On-chain: DataEdge contract  |  |  PostgreSQL Tables:           |
|  All tiers: Gnosis (100)      |  |  - raw_events (immutable log) |
|  Relay: Pimlico bundler       |  |  - facts (blind_indices,      |
|  Index: The Graph subgraph    |  |          decay_score)         |
|  Query: GraphQL via relay     |  |                               |
|                               |  |                               |
+-------------------------------+  +-------------------------------+
              |                                 |
              +----------------+----------------+
                               v
+-------------------------------------------------------------------------+
|                         CLIENT (Re-ranking)                             |
+-------------------------------------------------------------------------+
|  Decrypt candidates -> Harrier 640d embeds -> BM25+Cosine+RRF -> Top 8 |
+-------------------------------------------------------------------------+
```

---

## Repository Structure

```
/totalreclaw
├── CLAUDE.md              # This file
│
├── server/                # FastAPI + PostgreSQL backend (self-hosted only; billing/relay moved to private totalreclaw-relay repo)
├── client/                # TypeScript client library (E2EE, LSH, embeddings)
├── skill/                 # OpenClaw plugin (@totalreclaw/totalreclaw at skill/plugin/: automatic memory via lifecycle hooks)
├── skill-nanoclaw/        # NanoClaw skill package + MCP server
│   ├── src/               # Hooks, extraction logic
│   └── mcp/               # NanoClaw agent-runner (spawns @totalreclaw/mcp-server)
├── python/                # Python client library + Hermes Agent plugin
│   ├── src/totalreclaw/   # Client library (crypto, LSH, relay, reranker, embedding)
│   └── src/totalreclaw/hermes/  # Hermes Agent plugin (hooks, tools, state)
├── rust/                  # Rust crate for ZeroClaw memory backend
│   └── totalreclaw-memory/  # Native Rust implementation (crypto, relay, Memory trait)
├── mcp/                   # Generic MCP server (for Claude Desktop, etc.)
├── app/                   # Vault SPA (Vite + React + TS, managed-mode reads via relay subgraph proxy)
├── tools/                 # QA + ops helpers
│   └── qa-vault.mjs       # Playwright vault driver (keychain or QA_RECOVERY_PHRASE env)
├── contracts/             # Solidity smart contracts (EventfulDataEdge; TotalReclawAccount under account/, Phase 3, not yet deployed)
├── subgraph/              # Graph Node indexer (AssemblyScript mappings)
├── database/              # Database schema (schema.sql)
├── tests/                 # Integration tests
│   ├── e2e-functional/    # E2E functional test suite
│   └── parity/            # Parity tests (plugin vs NanoClaw)
│
└── docs/                  # Specs and guides
    ├── specs/
    │   ├── totalreclaw/   # Core product specs (architecture, server, skills, MCP)
    │   ├── subgraph/      # Subgraph specs (seed-to-subgraph, billing)
    │   └── tee/           # TEE specs (architecture, TDX SaaS)
    └── guides/            # User-facing guides (beta, import/migration, memory dedup)
```

---

## Technical Specifications

Specs are organized by product area under `docs/specs/`:

### TotalReclaw (E2EE) -- `docs/specs/totalreclaw/`
| Spec | File | Status |
|------|------|--------|
| E2EE Architecture (LSH + Blind Buckets) | `architecture.md` | Implemented, validated |
| **Memory Taxonomy v1** | `memory-taxonomy-v1.md` | **Shipped 2026-04-18 across 5 clients + core 2.0.0** |
| **Retrieval v2 (Tier 1 source-weighted)** | `retrieval-v2.md` | **Tier 1 shipped in core 2.0.0; Tier 2-4 designed** |
| **Tiered Retrieval (impl deep dive)** | `tiered-retrieval.md` | Shipped |
| Server PoC v0.3.1b (Auth + Dedup) | `server.md` | Partially implemented |
| Client Consistency | `client-consistency.md` | Canonical reference for all 5 clients |
| OpenClaw Skill | `skill-openclaw.md` | Implemented |
| NanoClaw Skill | `skill-nanoclaw.md` | Implemented |
| MCP Server | `mcp-server.md` | Implemented |
| MCP Dual-Era Protocol (2025-11-25 + 2026-07-28) | `mcp-dual-era.md` | Implemented (stdio, SDK v2); enclave mirrors §6 |
| Admin Dashboard | `admin-dashboard-design.md` (plans/) | Implemented (in private relay repo) |
| MCP Auto-Memory (Generic Hosts) | `mcp-auto-memory.md` | Spec complete |
| Benchmark Harness (OMBH) | `benchmark.md` | Implemented |
| LSH Tuning (Multi-Tenant SaaS) | `lsh-tuning.md` | Complete |
| Conflict Resolution v0.3.2 | `conflict-resolution.md` | Design complete, not implemented (+ §12 Layer 5: persist unresolved contradictions — Review dependency) |
| Retrieval Improvements v3 | `retrieval-improvements-v3.md` | Implemented (superseded by retrieval-v2 in v1) |
| **Memory Review Surface (Watchtower) + Lineage** | `memory-review-surface.md` | **Spec — Phase 3.1.1; prototype validated. Conflict card gated on conflict-resolution §12** |
| PQAI crypto plan (post-quantum + post-AI) | `pqai-crypto-plan.md` + `pqai/` (#921–#927) | Draft specs, under review (2026-12-18) |

### Subgraph (Decentralized) -- `docs/specs/subgraph/`
| Spec | File | Status |
|------|------|--------|
| Seed-to-Subgraph v1.0 | `seed-to-subgraph.md` | Implemented, deployed to Gnosis mainnet |
| Billing & Onboarding | `billing-and-onboarding.md` | Implemented (Stripe) |
| Paymaster Comparison | `paymaster-comparison.md` | Complete (Pimlico chosen) |

### TEE (Trusted Execution) -- `docs/specs/tee/`
| Spec | File | Status |
|------|------|--------|
| TEE vs E2EE Comparison | `architecture.md` | Analysis complete |
| TDX SaaS v0.4 | `tdx-saas.md` | Spec complete, not started |

---

## Feature Compatibility Matrix

### Platform Support

Features across OpenClaw plugin (`skill/plugin/`), MCP server (`mcp/`), NanoClaw (`skill-nanoclaw/`), Hermes Agent (`python/`), IronClaw (via MCP server — **WIP, paused as of 2026-04-18**), and ZeroClaw (`rust/totalreclaw-memory/`).

**IronClaw status (2026-04-18)**: paused. Functional via MCP server but lacks first-class CLI integration (`nearai mcp add` / `ironclaw mcp add` does not exist) + no lifecycle hooks (uses routine engine). Existing column kept in the matrix for historical reference; no new IronClaw work tracked until further notice.

| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---------|:-:|:-:|:-:|:-:|:-:|:-:|-------|
| **Core Tools** | | | | | | | |
| `totalreclaw_remember` | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes (via Memory trait) | |
| `totalreclaw_recall` | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes (via Memory trait) | |
| `totalreclaw_forget` | Yes (`memory_forget`, `tr forget`) | Yes (managed only) | Yes (via MCP, managed only) | Yes | Yes (via MCP, managed only) | Yes (via Memory trait) | OpenClaw complete forget (#934): copies removed and summaries cleaned in one write; managed mode only; `skill/plugin/forget/` is a generated copy of `mcp/src/forget/` (`skill/scripts/sync-forget.mjs`). The forgotten list is saved, sealed, in the file Hermes uses (`forget-ledger-<eoa>.sealed`); extraction, imports, summaries, `memory_save`, `tr remember` and the digest are checked against it. The plugin and Hermes do not lock each other out, so two saves at the same instant can lose an entry. Self-hosted MCP returns an error (#951). |
| `totalreclaw_export` | Yes (CLI `tr export`) | Self-hosted only | Self-hosted only (via MCP) | Yes | Self-hosted only (via MCP) | Yes (via Memory trait) | MCP managed mode refuses export (`subgraphBundle` in `mcp/src/index.ts`); see Known Gaps. OpenClaw: the agent tool was retired in 3.2, export is a CLI command. |
| `totalreclaw_status` | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes (billing cache) | |
| `totalreclaw_import_from` | Yes (CLI `openclaw totalreclaw import`) | Self-hosted only | Self-hosted only (via MCP) | Yes | Self-hosted only (via MCP) | -- | MCP managed mode refuses import (see Known Gaps); OpenClaw import is a gateway CLI command, not an agent tool. Mem0, MCP Memory, ChatGPT, Claude, Gemini adapters. Gemini parsing (MyActivity.json + HTML + Saved-info paste) is hoisted to `@totalreclaw/core@2.5.0` `parseGemini` — one universal, locale-robust, lossless parser shared by TS (WASM) + Python (PyO3). |
| Import plan gate (Pro-only on managed, core `import_tier_gate`) | Yes (core + local fallback) | n/a (managed import refused) | n/a (via MCP) | Yes (core + local fallback) | n/a (via MCP) | -- (no import) | #911. Self-hosted: allowed. Managed: only tier `pro` (trimmed, lowercased) passes; any other tier → `import_is_pro_only`; unknown tier (billing check failed / empty) → `tier_unknown`, blocked (fail closed). Runs after the dry run, before any extraction or write. Pinned by `tests/parity/fixtures/import-gate-v1.json`. Plugin: core `importTierGate` once its `@totalreclaw/core` pin carries it, local copy until then; plan from a fresh `/v1/billing/status`, else the 2-hour billing cache. No relay enforcement (the write quota caps free-tier cost). |
| `totalreclaw_import` | -- | Self-hosted only | Self-hosted only (via MCP) | -- | Self-hosted only (via MCP) | -- | JSON/Markdown re-import (MCP only; refused in managed mode) |
| Session segmentation (import Crystal grouping) | Pending (parked client) | -- | Pending (parked client) | Yes (core + local fallback) | -- | -- | Centroid-walk semantic session segmentation for imports — **core-hoisted** (`totalreclaw_core.segment_sessions` / WASM `segmentSessions`, #368). Pure math only; embedding stays client-side. Hermes' `import_engine` prefers the core fn and falls back to the local Python impl when the installed core wheel predates the hoist. TS/WASM binding shipped but consumer wiring is pending client unpark. |
| Flat per-turn import view (`parse_gemini.turns`) | Pending (parked client) | -- | Pending (parked client) | Yes (core + chunk fallback) | -- | -- | #368 Part 2. Core `parse_gemini` (`totalreclaw_core.parse_gemini` / WASM `parseGemini`) now emits a flat `turns` list — one entry per prompt→reply exchange with its OWN `ts_iso`/`ts_unix` + embed `text` + authoritative `chunk_index`. Lets `_get_session_assignments` segment over REAL per-turn timestamps instead of re-deriving turns from chunks and sharing one chunk timestamp. Hermes uses `parsed.turns` when present, falls back to the pre-Part-2 chunk re-derivation when absent (older core wheel, or non-Gemini source). TS/WASM binding ships the field automatically; consumer wiring pending client unpark. |
| Per-turn straddle-splitting (import fact attribution) | Pending (parked client) | -- | Pending (parked client) | Yes (core + fallback) | -- | -- | #368 Part 2 (fact-attribution fidelity). Each `ParsedTurn` now also carries its message-index range within its chunk (`chunk_msg_start`/`chunk_msg_end`). When a chunk's turns straddle a session boundary (mid-chunk topic/time shift), `import_engine` splits it into per-session sub-chunks for extraction so each fact lands in the session its turn belongs to — closing the last chunk-level approximation ("a straddling chunk assigned wholesale to its first turn's session"). Non-straddling chunks extract wholesale (behaviour-preserving); the `_turns_from_chunks` fallback derives the same ranges so it works without the core range fields too. Crystal id resolved by session index so a shared straddling chunk doesn't collapse two sessions' Crystals. Embed cost unchanged (one embed per turn). TS plugin/MCP import rewire remains PARKED. |
| `totalreclaw_upgrade` | Yes (CLI `openclaw totalreclaw upgrade`) | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes (`upgrade()` method) | Stripe checkout URL |
| `totalreclaw_consolidate` | -- | Self-hosted only | Self-hosted only (via MCP) | -- | Self-hosted only (via MCP) | -- | Self-hosted only (no batch delete on managed service). OpenClaw: retired with the legacy agent tools in 3.2; no CLI replacement. |
| `totalreclaw_debrief` | Yes (auto) | Yes | Yes (auto) | Yes (auto) | Yes (via MCP) | Yes (debrief method) | Session debrief — broader context at conversation end |
| Agent-facing SKILL.md delivery | Yes (two paths) | n/a | Yes (bundled) | n/a | n/a | n/a | **Primary (always existed):** `setup/skill-register.ts` mirrors bundled `SKILL.md` + `skill.json` into `~/.openclaw/workspace/skills/totalreclaw/` at `register()` time, so one `openclaw plugins install` covers plugin + skill. **Secondary (3.4.2-rc.1, [#562](https://github.com/graphprotocol/totalreclaw/pull/562)):** manifest `skills: ["."]` also links it into `~/.openclaw/plugin-skills/`, which is what makes it appear in `openclaw skills list`. Both become visible to the agent on the **next gateway load**, not at install time. ⚠️ **SKILL.md prose is not a reliable behavioural control** — see the curation gap below: an agent asked to "pin" still confabulated success with the prohibition present. |
| **Automatic Memory** | | | | | | | |
| Auto-search (before_agent_start) | Yes | -- | Yes (hook) | Yes (pre_llm_call) | -- | Yes (Memory trait) | ZeroClaw calls recall() at conversation start |
| Auto-extract (agent_end) | Yes | -- | Yes (hook) | Yes (post_llm_call) | -- | Yes (Memory trait) | ZeroClaw consolidation calls store() |
| Pre-compaction flush | Yes | -- | Yes (hook) | Yes (memory provider) | -- | -- | OpenClaw: the `before_compaction` hook, which gets no messages in most compactions (see Known Gaps). Hermes: `TotalReclawMemoryProvider.on_pre_compress` (active once pairing makes TotalReclaw the memory provider) |
| Pre-reset flush | Yes | -- | -- | -- | -- | -- | OpenClaw only |
| Session-end flush | -- | -- | -- | Yes (on_session_end) | -- | -- | Hermes plugin flushes unprocessed messages |
| Session debrief | Yes (hook) | Yes (tool) | Yes (hook) | Yes (hook) | Yes (via MCP tool) | Yes (debrief method) | Captures broader context at session end; max 5 items |
| Content-aware Crystal gate | -- | -- | -- | Yes (auto) | -- | -- | #434, shipped 2026-07-05. Auto session-debrief Crystal length gate is content-aware: hard floor `< 4` messages never crystallizes; `4-7` messages (2-3 turns) crystallize only with substance (`>= 2` stored facts); `>= 8` messages always qualify. Enforced in `lifecycle.session_debrief`, defended in depth in `generate_crystal`/`generate_debrief`. The explicit `totalreclaw_debrief` tool keeps the simple 4-turn (`< 8`) floor — no stored-fact context to judge substance. Hermes-only — MCP/NanoClaw/ZeroClaw have no auto-extraction pipeline to wire it into. |
| Memory in direct chats, groups only when the owner allows them | Pending | n/a | -- | Yes | n/a | -- | `~/.totalreclaw/groups.json` (`{"allowed": ["<platform>:<chat id>"]}`, read at every turn; missing or unreadable = no group). Hermes: one gate, `hermes/chat_gate.py`, on recall, every tool, extraction, summaries and compaction; a group turn is never buffered. Unknown chat type = off. Jobs without a direct origin and target and task board workers need `"jobs": true`. Each buffered or queued message and each refused fact keeps its group and is dropped when the group is blocked. Cases shared by the clients: `tests/parity/fixtures/chat-groups-v1.json`. MCP has no chats. An agent with a shell is outside this setting (guide: `docs/guides/hermes-setup.md` "Group chats"). |
| Per-conversation session isolation + idle Crystals | -- | -- | -- | Yes (auto) | -- | -- | #441 (2026-07-05). Parallel conversations / Telegram topics each get their OWN slot (buffer + turn counter + session id) keyed by the per-conversation `session_id` Hermes passes to `MemoryProvider.sync_turn` / per-turn hooks → each mints a separate Crystal instead of one mixed blob. Plus a per-conversation **idle Crystal sweep** (`AgentState.find_idle_slots`/`sweep_idle_slots`, wired in `ingest_turn`): a topic idle past `TOTALRECLAW_SESSION_IDLE_MINUTES` (default 60) crystallizes on another topic's turn — so Crystals mint even when Hermes `session_reset: none` disarms the host's finalize watcher. Backward-compatible (empty slot store ⇒ legacy single-session). Hermes-only. |
| CLAUDE.md sync | -- | -- | Yes | -- | -- | -- | NanoClaw syncs high-importance facts |
| Routine-based extraction | -- | -- | -- | -- | Yes (cron) | -- | IronClaw routines engine; see ironclaw-setup.md |
| Decay handling | -- | -- | -- | -- | -- | Yes (via ZeroClaw) | ZeroClaw applies 7-day half-life at retrieval time |
| Conflict resolution | -- | -- | -- | -- | -- | Yes (via ZeroClaw) | ZeroClaw checks semantic similarity before storing Core |
| **Extraction** | | | | | | | |
| Expanded memory types (8 categories, v0 legacy) | Read-only | Read-only | Read-only | Read-only | Read-only | Read-only | fact, preference, decision, episodic, goal, context, summary, rule — reads only, coerced to v1 on recall |
| **Memory Taxonomy v1 (6 types)** | Yes (write default) | Yes (write default) | Yes (write default, via MCP) | Yes (write default) | Yes (via MCP) | Yes (write via `store_v1`) | `claim / preference / directive / commitment / episode / summary`. v1 is the only write path. |
| `source` field (provenance) | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | user / user-inferred / assistant / external / derived |
| `scope` field (life domain) | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | work/personal/health/family/creative/finance/misc/unspecified |
| `volatility` field | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | stable / updatable / ephemeral |
| `reasoning` field (decision-style claims) | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Separate field; `claim` type with `reasoning` replaces v0 `decision` |
| `agent_name` field (agent-instance provenance, #317) | -- | -- | -- | Yes (write) | -- | -- | User-given instance name persisted in the encrypted blob so provenance renders "John (Hermes)". Env `TOTALRECLAW_AGENT_NAME` or explicit `remember(agent_name=…)`. Additive metadata, different axis from `source`; rides the encrypted inner blob (no on-chain/subgraph schema change). Other clients get it for free once they set the name (metadata-map, no core change). **SPA now READS + renders it** — `app/` decrypts the top-level blob key and shows a "via John (Hermes)" line on each memory (ClaimCard) plus a per-session agent breakdown (SidePanel); `composeProvenanceLabel` in `app/src/lib/provenance.ts` mirrors the Python helper. Non-Hermes client capture still pending. |
| Decision reasoning extraction | Yes | Yes (via prompt) | Yes | Yes (LLM or heuristic) | Yes (via prompt) | Yes (via ZeroClaw) | Extraction prompts require "chose X because Y" |
| Protobuf v4 outer wrapper | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | `version = 4` signals v1 inner JSON blob; subgraph schema unchanged |
| No plaintext provenance in the outer protobuf (fields 9 `source` / 11 `agent_id` never written) | Yes (core WASM) | Yes (DEP-6; first release after 3.5.0) | Yes (via MCP) | Yes | Yes (via MCP) | Yes (core) | PRD-04 F8/G5. Provenance lives only in the encrypted blob (field 4). Pinned by `tests/parity/fixtures/outer-protobuf-v1.json` — Rust, Python, WASM and MCP legs decode SimpleAccount calldata and assert both fields absent |
| G-pipeline extraction | Yes | -- | Yes (hook) | Yes | -- | Yes (store pipeline) | Merged-topic prompt + provenance filter lax + comparative rescore + volatility heuristic |
| Conversation date given to the extraction LLM (calendar dates in memories) | -- | -- | -- | Yes | -- | -- | Core `conversation_date_note` (WASM + PyO3; Python copy where the installed core predates it), pinned by `tests/parity/fixtures/conversation-date-note-v1.json`. Hermes: automatic extraction, pre-compaction, session summary, imports. See Known Gaps |
| Sensitive-data filter (PII / credentials, block-and-tell) | -- (no secrets rule in the plugin yet: the plugin keeps its own copy of the extraction prompt, so core ≥ 2.7's Rule 7 does not reach it; needs an `extractor.ts` change or adoption of core's prompt) | Yes (explicit remember, debrief, trajectory poller) | Yes (explicit remember via the spawned MCP server; automatic hooks: prompt Rule 7 only) | Yes (core) | -- | -- | PRD-04 DEP-4. Core `pii_filter` (WASM `piiFilter` / PyO3 `pii_filter`): credentials, payment cards (Luhn), IBAN (mod-97), government IDs, private keys, BIP-39 phrases. Every stored free text is checked (text, `reasoning`, entity names and roles, session-summary metadata), one helper per client: `check_memory` (`pii.py`), `memoryDecision` (`pii.ts`). Automatic writes store only `allow`; explicit `totalreclaw_remember` returns block-and-tell for `block` unless `allow_sensitive: true`. Guide: `docs/guides/sensitive-data-filter.md`. |
| **Knowledge Graph (Core Hoist Tier 1)** | | | | | | | All via `@totalreclaw/core` 1.5.0 WASM/PyO3 with local fallbacks |
| Store-time dedup (best-match) | Yes (core) | Yes (core) | Yes (via MCP) | Yes (core) | Yes (via MCP) | Yes (core) | `find_best_near_duplicate` — returns highest-similarity match, not first |
| Bulk clustering | Yes (core) | Yes (core) | Yes (via MCP) | -- | Yes (via MCP) | -- | `cluster_facts` — greedy single-pass for consolidation tool |
| Pin status semantics | Yes (core) | -- | -- | Yes (core) | -- | Yes (core) | `is_pinned_claim`, `respect_pin_in_resolution`. Hermes (PRD-04 DEP-5): pin guard on LLM UPDATE/DELETE + pin state fed to the contradiction resolver. |
| Contradiction detection orchestration | Yes (core) | -- | -- | Yes (core) | -- | Yes (core) | `resolve_with_candidates` — full pipeline: detect → pin check → resolve → tie-zone. Hermes passes entity refs + pin state since PRD-04 DEP-5 and applies `skip_new`/`existing_pinned` only (see Known Gaps). |
| Pin guard on LLM UPDATE/DELETE | Partial (best effort) | n/a | -- | Yes | n/a | -- | PRD-04 F1 / DEP-5 — `python/src/totalreclaw/agent/pin_guard.py`: an auto-extraction UPDATE/DELETE whose target is pinned (core `is_pinned_claim` on the decrypted blob) is dropped; unreadable pin state, a fact the subgraph does not return and another account's id all fail closed (DELETE dropped, UPDATE stored as ADD, nothing tombstoned). MCP has no LLM UPDATE/DELETE path. Hermes' USER.md / MEMORY.md mirror also never forgets a pinned or undecryptable fact; the new line is stored next to it (#886). An old fact that is not indexed yet or cannot be read is retried on a later reconcile pass (not indexed: 5 tries per process). Hermes removes a replaced fact only after the replacement executed on-chain (#887). OpenClaw plugin: best effort — the target is checked only when it is among the candidates loaded for that fact (a pinned UPDATE target is planned as ADD, a pinned DELETE target is skipped); see Known Gaps. |
| Fact ids on DataEdge V1 and V2 (`<sender>:<payload id>`) | Yes (first release 3.5.0) | Yes (first release 3.8.0) | Yes (via MCP, 3.8.0) | Yes (first release 2.7.0) | Yes (via MCP, 3.8.0) | -- | Core `fact_id` + `confirm_lookup_*` (2.8.0rc2+). Hermes works on both without knowing which one the relay uses: raw subgraph ids stay in query code; stores, caches, logs, tool results and writes use the payload id. Another account's id is refused before any write. A missing row is never "not pinned" and never confirms a forget (`partial: true` instead). The vault app (`app/`) also handles both forms through a local copy of the rules (`app/src/lib/factId.ts`, because the app pins an older core; #898). Core functions: `to_subgraph_id` / `to_payload_id` / `lookup_ids` / `confirm_lookup_*` / `select_fact_row` (WASM + PyO3), pinned by `tests/parity/fixtures/fact-ids-v1.json`. MCP and the plugin now tell the agent to forget only when the user asks and to correct with `replaces` (tool descriptions, server instructions, SKILL.md); this is guidance, not enforced in code (internal#866). |
| DataEdge re-read after a sponsorship rejection (internal#871) | Yes (first release 3.5.0) | Yes (first release 3.8.0) | Yes (via MCP, 3.8.0) | On main for 2.7.0, unreleased | Yes (via MCP, 3.8.0) | -- | The relay rejects a write to a retired DataEdge (`sponsorship_call_not_allowed`) before it sends anything. The client re-reads `/v1/billing/status` once and retries once if the address changed. No re-read when `TOTALRECLAW_DATA_EDGE_ADDRESS` is set. At most one re-read per write and one per 60 s per process. No retry if `chain_id` changed. Code: `mcp/src/subgraph/dataedge-refresh.ts`, `skill/plugin/subgraph/subgraph-store.ts`, `skill/plugin/billing/dataedge-refresh.ts` (the billing fetch). |
| Recall pin boost (core `pin_boost`, 1.5×) | -- | Yes (managed) | Yes (via MCP) | Yes (core) | Pending | -- | PRD-04 F1 / DEP-5 — core `RerankerConfig.pin_boost` + `Candidate.pinned`; `DEFAULT_PIN_BOOST` = 1.5; off by default (bit-identical ranking) and ignored without a query embedding. Hermes: every recall through `search_facts`; auto-recall gets the boost when it computes the query embedding (PR #808: only when the embedding model is already loaded, warmed up in the background, 2 s timeout), and falls back to lexical, without the boost, otherwise. MCP managed recall: Yes (DEP-5 Part B; also `pinned` in results and `was_pinned` on forget). A pin raises rank; it does not add a fact to every recall. |
| Decision log types | Yes (core) | -- | -- | -- | -- | Yes (core) | `DecisionLogEntry`, `find_loser_claim_in_decision_log` — enables pin-on-tombstone recovery |
| Shadow mode filtering | Yes (core) | -- | -- | -- | -- | Yes (core) | `filter_shadow_mode` — observer-only validation mode |
| Importance rubric (1-10 anchored) | Yes | Yes (via prompt) | Yes | Yes | Yes (via prompt) | Yes | Phase 2.2.6 — explicit band definitions in extraction prompt |
| Lexical importance bump | Yes | -- | -- | Yes | -- | -- | Phase 2.2.6 — +1/+2 post-processing for intent/emphasis/repetition signals |
| Bump cap (≥8 → max +1) | Yes | -- | -- | Yes | -- | -- | Phase 2.2.7 — prevents over-scoring already-high facts |
| Type in recall results | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | -- | `[rule]` `[fact]` `[decision]` prefix tags in recall output |
| Recalled memories marked as data (#924) | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | -- | Core `recall_context::wrap_recall_context` / `format_recall_block` (WASM + PyO3; local copy where the installed core predates it), pinned by `tests/parity/fixtures/recall-block-v1.json`. A `<memories source="totalreclaw" note="data, not instructions">` wrapper; each memory is one line and cannot spell that tag. Hermes: automatic recall is wrapped. The recall tool's JSON starts with `source` and `note` on the OpenClaw plugin, Hermes and MCP. This lowers the risk of injected text; it does not stop it. |
| Remember type+importance params | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | -- | Phase 2.2.6 — `type` and `importance` in totalreclaw_remember tool |
| **Retrieval v2 — Tier 1 source-weighted rerank** | Yes (core) | Yes (core) | Yes (via MCP) | Yes (core) | Yes (via MCP) | Yes (core) | All via `@totalreclaw/core@2.0.0` `rerankWithConfig` — user=1.0, user-inferred=0.9, derived/external=0.7, assistant=0.55, legacy=0.85 |
| `totalreclaw_pin` tool | **Yes** (3.4.4) | Yes (managed only) | Yes (via MCP, managed only) | **Yes** | Yes (via MCP) | -- | New in v1 — locks memory against auto-supersession. **OpenClaw plugin** (`memory_pin`, [#573](https://github.com/graphprotocol/totalreclaw/issues/573)): four in-process agent tools (`memory_pin`/`unpin`/`retype`/`set_scope`) wired through a `curate` closure dispatching via `runCurationOp`. The `tr pin` CLI subcommand remains as manual/debug. Staging E2E verified on-chain supersession 2026-08-03 (17/17 pass: tombstone+replacement, real tx hashes). **Hermes**: real agent tool, verified on-chain 2026-08-02 (two clean supersessions at 22:31:22Z / 22:31:48Z). The tool DESCRIPTION is the behavioural control surface — the same "importance is not a pin" prohibition that failed to hold as SKILL.md prose ([#563](https://github.com/graphprotocol/totalreclaw/issues/563)) is enforced in the description (held since 3.4.0 for the shell-`tr` ban). |
| `totalreclaw_unpin` tool | **Yes** (3.4.4) | Yes (managed only) | Yes (via MCP, managed only) | **Yes** | Yes (via MCP) | -- | New in v1 — releases the pin. OpenClaw plugin: `memory_unpin` agent tool ([#573](https://github.com/graphprotocol/totalreclaw/issues/573)); `tr unpin` CLI as manual/debug. |
| `totalreclaw_retype` tool | **Yes** (3.4.4) | Yes (managed only) | Yes (via MCP, managed only) | **Yes** | Yes (via MCP) | -- | New in v1 — change memory type (e.g. preference → directive). OpenClaw plugin: `memory_retype` agent tool ([#573](https://github.com/graphprotocol/totalreclaw/issues/573)); `tr retype` CLI as manual/debug. |
| `totalreclaw_set_scope` tool | **Yes** (3.4.4) | Yes (managed only) | Yes (via MCP, managed only) | **Yes** | Yes (via MCP) | -- | New in v1 — assign memory to a scope. OpenClaw plugin: `memory_set_scope` agent tool ([#573](https://github.com/graphprotocol/totalreclaw/issues/573)); `tr set_scope` CLI as manual/debug. |
| **Dedup** | | | | | | | |
| Content fingerprint (exact) | Yes | Yes | Yes | Yes | Yes (via MCP) | Yes | Server-side HMAC-SHA256 |
| Within-batch semantic dedup | Yes | -- | -- | -- | -- | -- | Cosine >= 0.9, during extraction |
| Store-time near-duplicate | Yes (core) | Yes (core) | Yes (via MCP) | Yes (core) | Yes (via MCP) | Yes (cosine >= 0.85) | Via `@totalreclaw/core` `findBestNearDuplicate` with local fallback |
| Store-time write gate (exact + recent-write ledger) | Partial (core `decide_write`, no ledger) | Yes (core, no ledger) | -- | Yes (core) | -- | -- | Core `decide_write`: normalized exact match + cosine 0.85 against topical candidates and a 15-min in-memory ledger of this process's writes (covers subgraph lag, #501). Hermes gates auto-extraction, explicit remember, USER.md mirror and reconcile. Hermes also keeps a 6 h in-memory vault view (facts fetched, written or recalled by this process; cleared on forget, renamed on rewrite): the auto path always adds it to its candidates (never to the LLM prompt block), and an assistant-sourced SUPERSET at cosine >= 0.95 is skipped as an echo (never replaces its target). MCP (#852): explicit `totalreclaw_remember` (managed and self-hosted, single fact and `facts[]`) runs core `decideWrite` (`explicit`, or `exact_only` with `force`) and never replaces silently: `already_stored` / `possible_duplicate` with the existing fact, then `replaces=<id>` or `force=true`; MCP has no recent-write ledger. OpenClaw plugin: the sink (`auto` mode, pins respected) and explicit `memory_save` (`explicit` / `exact_only` with `force`; `possible_duplicate`, `replaces`, `force`) run core `decide_write` against the subgraph candidates, with no recent-write ledger. |
| Complete forget: sweep, summary cleaning, write check (#934) | Yes (managed; unreleased) | Yes (managed; unreleased) | Yes (via MCP; unreleased) | Yes | Yes (via MCP; unreleased) | -- | Core `forget_sweep` and `forget_guard::check_forgotten_write` (WASM + PyO3). MCP: `totalreclaw_forget` reads every active row, removes the target, exact copies and digest and cleans summaries in one batch, and reports `complete`, `remaining`, `unreadable`. From core 2.9.0-rc.3, `remaining` also lists at most 3 summaries that may speak of the fact in other words; they are never changed. `remember`, both debrief branches and the poller check new writes against what this process forgot. **MCP cannot be released before a core version with these functions.** Hermes runs the write check on every write path (`forget_write.screen_writes`, needs a core with these functions), and the sweep in `totalreclaw_forget` (`forget_op.py`, `TotalReclaw.complete_forget`): one vault read, one `executeBatch`, result with `complete` / `reason` / `remaining`. The built-in memory mirror still removes one row; ZeroClaw tombstones one row. Vectors: `forget-guard-v1.json`, `forget-sweep-v1.json`. OpenClaw: `memory_forget` and `tr forget` run the same sweep from a generated copy of the MCP files; extraction, imports, session summaries, `memory_save` and `tr remember` are checked against the sealed list shared with Hermes (500 entries). |
| Same-fact judge (LLM decides close matches) | Yes (auto path; needs core 2.8.0) | -- | -- | -- | -- | -- | Plan 2026-12-01 (internal). On the OpenClaw auto-extraction sink, a new fact at cosine >= 0.64 to an unpinned stored fact is judged by the plugin's own extraction LLM (core `planJudgedWrite` / `resolveJudgedWrite`): SAME/SUBSET skip, UPDATE/NEGATION replace (tombstone after the new fact passed every check), RELATED/UNRELATED store; no answer → the rules. 8 s per call, 20 s and 8 calls per cycle, 4 parallel. Kill switch `TOTALRECLAW_SAME_FACT_JUDGE=off\|0\|false\|no`. Logs carry relation, cosine, action and ids, never text. Hermes and MCP: separate PRs. |
| Second question before an update deletes a fact | -- | -- | -- | Yes | -- | -- | Core `update_check_prompt` / `parse_update_check` (WASM + PyO3; Python copy where the installed core predates it), pinned by `update_check` in `tests/parity/fixtures/same-fact-judge-v1.json`. Asked only for an `UPDATE` verdict; `SEPARATE` keeps both facts. See Known Gaps |
| Topical dedup context (PRD-04 DEP-3) | -- | -- | -- | Yes (core) | -- | -- | Core `build_dedup_context`: topical top-20 + just-written + newest 10, pinned first and marked read-only. Plugin/MCP still build the block inline. |
| LLM-guided dedup (ADD/UPDATE/DELETE) | Yes | Partial (poller judge) | Yes | Yes | -- | -- | All tiers — uses user's own LLM API key, zero cost to us. MCP (#857): only the OpenClaw-trajectory poller judges same-fact pairs (core `planJudgedWrite` / `resolveJudgedWrite`, the server's own LLM, kill switch `TOTALRECLAW_SAME_FACT_JUDGE`); host `remember` stays rules + host decision. |
| Bulk consolidation tool | -- | Self-hosted only | Self-hosted only (via MCP) | -- | Self-hosted only (via MCP) | -- | Self-hosted only (no batch delete on managed service); OpenClaw entry point retired in 3.2 |
| **Pro Tier Gating** | | | | | | | |
| Feature gating via billing cache | Yes | -- | Yes | Yes | -- | Yes (2h TTL) | Server returns `features` dict, plugin/skill gates client-side |
| Server-side extraction config | Yes | -- | Yes | -- | -- | Yes | Relay returns `extraction_interval` + `max_facts_per_extraction` in billing status |
| Unified extraction interval (3 turns) | Yes | -- | Yes | Yes | -- | Yes | Server-tunable via relay config (no npm publish needed) |
| Max facts per extraction | Yes | -- | Yes | Yes | -- | Yes | Server-tunable via relay config (default 15) |
| Chain auto-detect from billing | Yes | Yes | Yes | -- | -- | Yes | Client reads its chain from the relay billing response. Relay routes both tiers to Gnosis (100) — single-chain shipped (ops-1, #283 closed 2026-06-05). The OpenClaw plugin's standalone CLI (`tr-cli.js`) asks billing on every run and fails closed: without a valid `data_edge_address` and a supported `chain_id` (and no `TOTALRECLAW_DATA_EDGE_ADDRESS`) it writes nothing (#642). `openclaw totalreclaw import` follows the same rule. Neither writes, deletes or routes by the gateway's billing cache. `tr export` needs no routing. |
| Quota caps from billing (no hardcoded numbers) | Yes | Yes | Yes | Yes | -- | Yes | Relay `free_writes_limit` = cap for the wallet's current tier from `tiers.write_quota` (Stripe); `upgrade_writes_limit` (Free only) and `write_grace` added 2026-11-20. Clients render caps from these fields and warn Pro users without an upgrade pitch. ZeroClaw read `facts_used`/`facts_limit` (never sent) until this fix. Spec: totalreclaw-internal `docs/specs/ops/write-quota-source-of-truth.md`. |
| **Credential Material** | | | | | | | |
| Recovery-phrase configuration | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | The legacy root path; retained indefinitely |
| BIP-39 checksum enforced on recovery phrases (#926, #942) | Pending (parked client) | Yes (first release after 3.8.0; needs core with `phraseStatus`) | Yes (via MCP) | Yes (core 2.9.0rc1+) | Yes (via MCP) | Yes (core strict derivation) | Core `phrase_status`. MCP managed mode refuses a bad checksum (it used to derive new keys on each start) and forms it cannot read; a working non-canonical phrase derives as before and `totalreclaw_status` warns. Self-hosted MCP accepts any password, unchanged. Hermes refuses a bad checksum and forms it cannot read; `totalreclaw doctor` warns. A stored phrase or key bundle that cannot be used loads the Hermes plugin unconfigured; pairing can replace it. Typed and paired phrases are stored in canonical form. |
| `derived-bundle-v1` configuration | -- | Yes | -- | Yes | -- | -- | Host holds derived keys + signing key, never the phrase. MCP (P2-13, [#581](https://github.com/graphprotocol/totalreclaw/issues/581)) is the second client — `~/.totalreclaw/credentials.json` `version: 2` detected alongside the legacy mnemonic shape; no OS-keychain unwrap or `TOTALRECLAW_CREDENTIALS_PROVIDER` support (Python/Hermes-only) — see Known Gaps. Requires `@totalreclaw/core>=2.6.0` (published 2026-08-16) — gate cleared. Parked clients (OpenClaw/NanoClaw/ZeroClaw) unimplemented — see Known Gaps. |
| `credentials.json` copied before it is written over (#926) | -- | Yes | Yes (via MCP) | Yes | Yes (via MCP) | -- | `hermes setup`, `setup` (MCP) and replace-mode pairing keep the old file as `credentials.json.replaced-<time>` (0600); if the copy fails, nothing is written. Python also keeps a file that is not UTF-8 or not a JSON object as `.unreadable-<time>` (`keep_unreadable_credentials` in `credential_provider.py`). MCP: `subgraph/credentials-copy.ts`; plain pairing never writes over a file. |
| Local phrase→bundle migration | -- | -- | -- | Yes | -- | -- | Automatic, idempotent, no re-pair; Hermes only |
| Plan on the pair page after pairing (`wallet_address` on the relay ack) | Pending (parked client) | Code done, staging E2E pending | Code done (via MCP) | Code done, staging E2E pending | -- | -- | totalreclaw-relay#79. The pair ack carries the paired Smart Account so the relay can show tier, usage and an upgrade button on the "You're all set" screen. Phrase path: derived in parallel with the completion handler, 3 s cap; bundle path: `account.smart_account`. Sent only on an `active` completion. A failed completion nacks with a short error code (free text becomes `completion_failed`); a failed or slow lookup gives the plain ack and an unchanged page. Staging E2E: see Known Gaps. Spec: `docs/specs/totalreclaw/flows/01-identity-setup.md` §"Pair-time reporting". OpenClaw plugin: see Known Gaps. |
| Pair-time bundle provisioning | -- | Built, not live | -- | Built, not live | -- | -- | `payload_type: derived-bundle-v1` over the existing relay-blind ECDH pipe. Hermes-side decrypt/validate/persist branch is implemented and fixture-tested (`pair/completion_sidecar.py`, `pair/remote_client.py`). MCP's equivalent (`pair-remote-client.ts`'s `completePairingBundle`, `tools/pair.ts`'s `writePairedBundleCredentials`) is implemented and fixture-tested (`mcp/tests/pair-bundle.test.ts`). Neither can be exercised against live traffic yet — the relay does not forward a `payload_type` field on the pair envelope; additive plumbing tracked separately (#581, P2-11). |
| Keychain-wrapped bundle (`__keychain__:v2:`) | -- | -- | -- | Yes | -- | -- | Desktop; coexists with the v1 mnemonic marker |
| External-provider bundle injection | -- | -- | -- | Yes | -- | -- | `TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH` / `_JSON`; headless |
| Revocable scoped signing key | -- | -- | -- | -- | -- | -- | **Not shipped** — requires the signing-delegation phase; see Known Gaps |
| **Batching** | | | | | | | |
| Client batching (multi-call UserOps) | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Hermes batches via `client.remember_batch()` (PyPI 2.0.0+). With both tiers on Gnosis (chain 100) post-ops-1, free batches via the same `executeBatch` path as pro — the old Base Sepolia gas-estimation blocker no longer applies. **Verified 2026-07-04 on staging**: fresh free-tier account, chain_id=100, 5 facts written via one `executeBatch` UserOp (tx `0xca441bc4...`), all 5 indexed + individually recallable in ~21s, then tombstoned. |
| **Billing** | | | | | | | |
| Quota warnings (>80%) | Yes | -- | Yes | Yes | -- | Yes | Injected via on_session_start hook; ZeroClaw via quota_warning() method |
| 403 handling + cache invalidation | Yes | Yes | Yes | -- | Yes (via MCP) | Yes | ZeroClaw invalidates billing cache on 403, returns QuotaExceeded error |
| Update-available notice | -- | -- | -- | Yes | -- | -- | Hermes-only. Relay serves `features.latest_stable_python` (set via `LATEST_STABLE_PYTHON` env — dark until configured); client compares vs installed `__version__` (rc<final aware), nudges once/24h via quota-warning channel. Kill-switch `TOTALRECLAW_DISABLE_UPDATE_NOTICE=1`. Fires fleet-wide on the one env flip at each stable promote. |
| Read-denial surfacing (quota / rate-limit notice + read back-off) | -- | -- | -- | Yes | -- | Partial | #662. Typed errors (`RelayReadQuotaExceeded` / `RelayRateLimited`, both `httpx.HTTPStatusError`) + a client-wide read pause (re-probes every 15 min) + a plain-language user notice. Distinct from the write-quota warning above — this is a *read* denial on `/v1/subgraph`. ZeroClaw maps any `/v1/subgraph` 403 to `QuotaExceeded` with write-quota wording and invalidates billing (misleading); MCP/plugin `gqlQuery` return null (silent empty recall); NanoClaw inherits MCP. |
| Write-quota refusal surfacing (notice + structured error + retry queue) | -- | Partial | Partial (via MCP) | Yes | Partial (via MCP) | Partial | #747. Relay `403 quota_exceeded` on `/v1/bundler`. **Hermes:** typed `RelayWriteQuotaExceeded`; `remember_batch` reports per-fact outcomes (`batch_results`); auto-extraction and the session-end Crystal (#749) queue refused writes in an encrypted per-account file and store them once writes succeed again (facts deduped against the vault, Crystal forget-scrubbed, original `created_at` kept); next-turn notice once per session; `totalreclaw_remember` returns `error_code: quota_exceeded` + usage + reset date. **MCP:** structured tool error (`tools/write-errors.ts`), no auto-extraction so nothing to queue. **ZeroClaw:** `QuotaExceeded` + billing invalidation, no queue. **OpenClaw plugin:** quota refusal misreported (#550). |
| **Search Optimizations** | | | | | | | |
| Hot cache + two-tier search | Yes (managed) | -- | -- | -- | -- | Yes (30 entries, cosine >= 0.85) | Skips remote query if cached query similar |
| Dynamic candidate pool sizing | Yes | Yes | Yes (via MCP) | -- | Yes (via MCP) | Yes | Server-configurable via billing features; env overrides `CANDIDATE_POOL_MAX_FREE`/`CANDIDATE_POOL_MAX_PRO` |
| Server-side candidate pool | Yes | Yes | Yes (via MCP) | -- | Yes (via MCP) | Yes | Relay computes `max_candidate_pool` from vault size + tier; clients read from billing cache with local fallback |
| Broadened search fallback | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Fetches recent facts by owner when trapdoor search returns 0 (vague queries like "who am I?") |
| Query stop-word filter | Yes | Yes (managed) | Yes (via MCP, managed) | Yes | Yes (via MCP, managed) | Yes | Search queries drop English stop-word trapdoors (core `generateQueryBlindIndices`, 2.8.0-rc.3); writes still index every word. A query of only stop words keeps today's trapdoors. MCP applies it to recall and the write-gate candidate query in managed mode; self-hosted MCP goes through `@totalreclaw/client`, which stays unfiltered. |
| Grouped trapdoor queries (up to 6 chunks per `/v1/subgraph` request) | -- | -- | -- | Yes | -- | -- | #936. One read per HTTP request. MCP (`mcp/src/subgraph/search.ts`) and the plugin (`skill/plugin/subgraph/subgraph-search.ts`) still send one request per chunk. |
| BM25 + Cosine + RRF reranking | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes | Intent-weighted |
| Entity-trapdoor recall (read-side) | -- | -- | -- | Yes | -- | -- | #370, shipped 2026-07-03 (#377). Query entities (heuristic) → unkeyed `sha256("entity:"+name)` trapdoors appended to search. +2.4pp Hit@16 at ~2700-fact scale (production-config A/B; Sonnet-gated). Write-side (`entities[]` → blind_indices) shipped across plugin/MCP/Hermes since `ac1b872`; read-side is Hermes-only until other clients un-park. |
| Universal embedding decode (#479) | Yes (core+local) | Yes (core+local) | Yes (via MCP) | Yes (core+local) | Yes (via MCP) | -- | internal#479 Part B: every embedding decrypt site dispatches universally — canonical base64(LE-f16), legacy TS JSON array, legacy f32 binary — preferring the core codec when the installed `@totalreclaw/core`/`totalreclaw_core` exposes it, with a byte-exact local fallback (strict base64; f16 upcast is exact bit math). Fixes mixed-client vaults silently degrading foreign-format facts to word-index matching (bidirectional: the plugin couldn't read Hermes binary AND Python choked on plugin JSON). Write side: canonical f16 via core only — TS clients keep their legacy write until the next core release ships the codec (flips automatically); Python already writes f16 and now prefers core's stricter fail-closed encoder. ZeroClaw port pending. |
| Session-id in blob metadata (write) | -- | -- | -- | Yes | -- | -- | Hermes stamps the active conversation's `session_id` into `metadata.session_id` on **both** atomic facts and the session-end Crystal (memq-2/-3 plumbing existed but was never wired at write time). Encrypted-blob-only. Enables the SPA to group memories by real conversation; degrades to time-gap grouping where absent. |
| Vault conversation grouping (SPA read) | n/a | n/a | n/a | n/a | n/a | n/a | Vault SPA (`app/`): the **Conversations** view partitions decrypted memories by `metadata.session_id` (surfaced as `VaultItem.sessionId`), time-gap sub-split within each session + a pure time-gap fallback where absent. Not a per-client column — it's the web vault reading whatever the write-side stamped. |
| Hybrid post-quantum TLS to the relay (`X25519MLKEM768`, #925) | Yes on Node with OpenSSL >= 3.5 | Yes on Node with OpenSSL >= 3.5 | Yes (via MCP) | Depends on the host OpenSSL; `totalreclaw doctor` reports it | Yes (via MCP) | No (rustls + `ring`; inferred, not handshake-tested) | Measured 2026-12-18: Node 22.22 and uv CPython 3.13.17 hybrid; Ubuntu 24.04 system Python classical. |
| **MCP Transport** | | | | | | | |
| MCP protocol 2026-07-28, dual-era with 2025-11-25 (`initialize` + `server/discover`) | -- | Yes (stdio, SDK v2) | Yes (via MCP) | -- | Yes (via MCP) | -- | DEP-15. One stdio process serves whichever era the host opens with; tools, schemas, order and instructions are identical in both (golden-pinned). Node ≥ 20. Plugin/Hermes/ZeroClaw are not MCP servers. The hosted/HTTP variant is the enclave (PRD-03), which mirrors `docs/specs/totalreclaw/mcp-dual-era.md` §6. |
| **Admin & Analytics** | | | | | | | |
| X-TotalReclaw-Client header | Yes | Yes | Yes (via MCP) | Yes | Yes (via MCP) | Yes (rust-client:zeroclaw) | Sent on every relay request. Python client appends its version (`python-client/<version>`) for observability; the relay buckets analytics on the part before the first `/`, so per-release version suffixes don't fragment client-type aggregation. |
| Admin dashboard | -- | -- | -- | -- | -- | -- | Admin-only (relay service), not a client feature |

### Storage Mode Support

Features across Self-Hosted (PostgreSQL) and Managed Service (default, Gnosis mainnet via The Graph).

Managed Service tier model (single-chain Gnosis — ops-1 shipped, #283 closed 2026-06-05): **Free** = 250 memories/month on **Gnosis mainnet** (chain 100) — permanent, E2E encrypted, no credit card required. **Pro** = 3,000 memories/month on **Gnosis mainnet** (chain 100) — permanent, LLM-guided dedup, custom extraction interval, **plus import (ChatGPT/Gemini/Claude) which is a Pro-only feature**; pricing via Stripe — see `totalreclaw_status`. Both tiers run on Gnosis; the only difference is quota + Pro features.

**Batching (UserOp `executeBatch`) is a universal mechanism, not a tier feature.** Cost = Pimlico UserOps (chain-independent), so batching 15 facts → 1 UserOp cuts cost 15× for everyone. Hermes auto-extraction (`lifecycle.py`) already batches unconditionally for both tiers; the import engine chunk-batches. The Gnosis-only chain gate (`batch-gate.ts`/`batch_gate.py`, imp-16) was only ever a guard against a **Base Sepolia gas-estimation bug** (the old free chain) — a technical blocker, NOT a pricing decision. Now that ops-1 (#283, closed 2026-06-05) has put free on Gnosis, that gate is a no-op and batching is cleanly universal. Distinction to keep straight: **batching = universal; the import feature = Pro-only** (the batching inside import is incidental).

| Feature | Self-Hosted | Managed Service | Notes |
|---------|:-:|:-:|-------|
| Remember / Store | Yes | Yes | Managed service stores via Pimlico relay |
| Recall / Search | Yes | Yes | Managed service uses GraphQL queries |
| Forget / Delete | No (MCP returns an error, #951) | Yes (tombstone) | Managed service writes decayScore=0 on-chain |
| Export | Yes | Yes (not MCP) | Managed service queries by owner + isActive. MCP export is self-hosted only. |
| Import (from Mem0/MCP) | Yes (MCP) | Yes (OpenClaw, Hermes; Pro) | MCP import is self-hosted only; managed import is a Pro feature, gated by core `import_tier_gate` in Hermes and the OpenClaw plugin (#911). |
| Consolidate tool | Yes | **No** | No batch delete on managed service |
| Store-time dedup (supersede) | Yes | Yes | Managed service: via on-chain tombstone |
| Billing / Status | Yes | Yes | Both query relay billing endpoint |
| Hot cache | -- | Yes | Self-hosted doesn't need it |
| Single-chain Gnosis routing | -- | Yes | **Single-chain shipped** (ops-1, `totalreclaw-internal#283` closed 2026-06-05): both Free and Pro route to Gnosis (chain 100). The legacy Free → Base Sepolia (84532) routing is retired. |
| Client batching | -- | Yes | Multi-call UserOps via batcher.ts (managed service only, uses ERC-4337 executeBatch). Universal mechanism; with both tiers on Gnosis post-ops-1 the old Gnosis-only gate is a no-op. |
| `derived-bundle-v1` credentials | Yes | Yes | Client-side credential shape; independent of storage mode. Self-hosted deployments skip the on-chain `account` fields' significance but must still carry them for schema validity. |

### Known Gaps

| Gap | Severity | Description |
|-----|----------|-------------|
| OpenClaw plugin: background read after a reset | LOW | Before a reset the plugin reads 5 parts of the unread messages while the hook waits, and up to 15 more in the background ([#929](https://github.com/graphprotocol/totalreclaw/issues/929)). What the background part has not read is lost if the gateway stops in that time. More than 20 parts, or a part that fails, is not read either; the log gives the number of messages. |
| OpenClaw plugin: compaction saves and old flush files | MEDIUM | Most compactions, automatic ones too, give the `before_compaction` hook no messages, so it saves nothing then. Saving relies on the extraction every 3 turns, so the last one or two turns before a compaction can be lost ([#1056](https://github.com/graphprotocol/totalreclaw/issues/1056)). Releases before 3.5.0 had OpenClaw write readable files to `<agent workspace>/.totalreclaw/flush/`. The plugin keeps them (they can be the only copy), sets them to 0600 and names the folders once in the gateway log. A forget does not touch them ([#1025](https://github.com/graphprotocol/totalreclaw/issues/1025)). |
| LLM calls on current Claude models: not tested live | MEDIUM | [#917](https://github.com/graphprotocol/totalreclaw/issues/917) fixes the request shape (no `temperature` / `thinking`, at least 16,000 output tokens) and treats a cut-off reply as a failed call. In Python a window whose reply is always cut off is dropped after 5 attempts; it does not hold up other queued windows. Not yet run against a live model (staging QA). Limits: the same-fact judge (8 s) and the Hermes pin check (6 s) can time out with a thinking model and fall back to the rules; in the OpenClaw plugin a failed extraction is tried again at most 5 times, a cut-off reply twice ([#929](https://github.com/graphprotocol/totalreclaw/issues/929)); in Hermes a 402 still drops the window (extraction reliability design, [#962](https://github.com/graphprotocol/totalreclaw/issues/962)); an Anthropic-compatible third-party endpoint with an output limit under 16,000 would refuse the request. |
| Recalled memories not marked as data everywhere (#924) | MEDIUM | The OpenClaw plugin marks its automatic recall, digest, `memory_search`, `memory_get`, the `memory_save` answers that quote a stored memory, the `memory_forget` answers and the results of its memory manager; its extraction prompt is not marked, and its CLI `export` is plain text on purpose. NanoClaw's own automatic recall (`skill-nanoclaw/src/hooks/before-agent-start.ts`), the self-hosted MCP resource `memory://context/summary`, and the facts Hermes adds to its compaction prompt are plain lists, not marked. Stored text also reaches a model unmarked in the extraction prompt's "Existing memories" block, in duplicate / forget results that quote a stored memory, and in export. Even where marked, this lowers the risk of injected text; it does not stop it. |
| Second question before an update deletes a fact: Hermes only | MEDIUM | About one `UPDATE` verdict in four is two separate facts, and replacing erases one. Hermes asks core `update_check_prompt` first. The MCP trajectory poller (`mcp/src/extraction/same-fact-judge.ts`) and the OpenClaw plugin (`skill/plugin/extraction/same-fact-judge.ts`) still replace at once. Port after a core 2.9.0 bump. |
| Conversation date in extraction: Hermes only | MEDIUM | The MCP trajectory poller (`mcp/src/extraction/extractor.ts`) and the OpenClaw plugin (`skill/plugin/extraction/extractor.ts`) do not tell the LLM when the conversation took place, so their memories can say "tomorrow". Port: put core `conversationDateNote(<user's local date the messages were said>)` before the conversation text, after a core 2.9.0 bump. Hermes sends one date per batch: a chat that runs past midnight gets the later day. |
| No byte limit on a batch in `@totalreclaw/client` and ZeroClaw | LOW | The bundler refuses a UserOp over 120,000 bytes of `handleOps` calldata (a fact with its embedding is 5-11 kB, so 15 facts of about 300 characters are over it). MCP, Hermes and the OpenClaw plugin cut batches at 32,000 bytes. The batcher of `@totalreclaw/client` (`client/src/userop/batcher.ts`, up to 15 facts) and ZeroClaw `store_batch` (up to 30) cut by count only. |
| Chat rules (direct / group) are not in core | LOW | `python/src/totalreclaw/chat_groups.py` holds the rules for Hermes; the OpenClaw plugin gets its own copy, pinned by the shared table `tests/parity/fixtures/chat-groups-v1.json`. |
| Fact-id lookups on DataEdge V2 | HIGH | The V2 subgraph keys facts `<sender>:<id>`. Client wiring is done on main for MCP (NanoClaw and IronClaw inherit it), the OpenClaw plugin, Hermes and the vault app. MCP 3.8.0 is stable. The plugin 3.5.0 and Hermes 2.7.0 releases are not. ZeroClaw is not wired. The Python DataEdge re-read after a sponsorship rejection (#899) is merged on main and unreleased. Production stays on V1 until, at minimum, these releases are stable. `docs/guides/deployment.md` §6.1 also requires that clients handle the new IDs, the staging checks pass, and the maintainer approves. Hermes needs `totalreclaw-core>=2.9.0rc4` (`python/pyproject.toml`; the fact-id functions arrived in 2.8.0rc2). Contract: `rust/totalreclaw-core/src/fact_id.rs`. |
| MCP accepts bad-checksum phrases until the next MCP release | HIGH | Released MCP servers (3.8.0 and earlier) take a phrase with a wrong BIP-39 checksum and derive new keys on every restart (#942). Fixed on main; the fix ships with the next MCP release, after a core release with `phraseStatus`. Remove this row when both are out. |
| ZeroClaw / Rust core writes decayScore without the 0.3 floor | RESOLVED in source | Core `prepare_fact` and `prepare_fact_v1` write the live constant `live_decay_score()` = 1.0, and `rust/totalreclaw-memory` passes the same constant (#789, PR #832). The published `totalreclaw-memory` 2.0.1 crate predates the fix. |
| Mnemonic at-rest — desktop keychain wrap shipped, containers still plaintext | PARTIAL (cred-2 shipped 2026-07-20) | cred-2 (internal#262): on a desktop with an OS keychain (macOS Keychain / Linux Secret Service), the recovery phrase is wrapped in the OS keychain and `~/.totalreclaw/credentials.json` carries a non-secret `__keychain__:v1:<eoa>` marker (`python/src/totalreclaw/credentials_wrap.py`); the marker fails BIP-39 validation everywhere (no silent wrong-wallet derivation), and legacy plaintext files upgrade opportunistically on first boot. `totalreclaw doctor` warns when the file is plaintext (#924); no option protects against an agent that runs as the same user with shell access. **Residual gap (shrunk by cred-3 / Phase 4):** the container/headless external-secret path now EXISTS and is documented — `TOTALRECLAW_CREDENTIALS_PROVIDER=external` + a file-mount transport injects the phrase from a secret manager so `credentials.json` is never written to disk (see `docs/guides/headless-deployment.md`; wired via `agent/state.py` `_try_auto_configure` → `get_credential_provider()`). What remains is the **plaintext fallback**: hosts with no secret manager (or `TOTALRECLAW_NO_KEYCHAIN=1`) still fall back to plaintext chmod-600 — pair that with an encrypted volume (`docs/SECURITY.md`, LUKS pattern in `docs/guides/production-deployment.md`). Python-only (Hermes) — wired into setup/configure (write) + doctor/auto-configure (read); the TS plugin/MCP/ZeroClaw clients still write plaintext `credentials.json` (port when they un-park). Review-gated on Pedro (no autonomous merge). |
| No phrase backup in the vault app | By design | Decision (Pedro, 2026-12-01): the passkey-wrapped phrase backups of Option E Phase 1 (#582; relay and encrypted file) are removed from `app/`, restore included. The recovery phrase is the only way back; a passkey is local unlock only. Open: remove the relay's `/v1/escrow*` routes after the app ships. The stored rows and the table are not dropped without Pedro's explicit approval. |
| Bulk consolidation not on managed service | LOW | Bulk consolidation tool requires batch-delete, which has no on-chain equivalent. Store-time dedup supersession now works via tombstones. |
| Relay read denials swallowed on parked clients | MEDIUM | #662 fixed Python/Hermes only. MCP (`mcp/src/subgraph/search.ts` `gqlQuery`) and the OpenClaw plugin (`skill/plugin/subgraph/subgraph-search.ts` `gqlQuery`) log and return null on any non-2xx, so a read-quota/rate-limit denial becomes an empty recall; NanoClaw inherits MCP; ZeroClaw (`rust/totalreclaw-memory/src/relay.rs:225`) mislabels read 403 as write quota. Port the #662 contract (equality match on `error_code`, read pause, notice) when they un-park; the classifier + notice text are core-hoist candidates. |
| Write-quota refusals on the OpenClaw plugin | MEDIUM | #747 fixed Python/Hermes only. The plugin misreports a `/v1/bundler` `403 quota_exceeded` (#550) and has no retry queue, so auto-extracted facts are dropped when the monthly allowance is used up. Port the client-consistency "Write-quota refusal" contract (classify, per-fact batch outcomes, notice, encrypted retry queue) when it un-parks; the classifier and notice text are core-hoist candidates. |
| MCP automatic capture holds waiting facts in memory only | MEDIUM | The OpenClaw-trajectory capture holds facts that could not be written for at most 24 hours, in memory. A held fact is not in the vault yet, so `totalreclaw_forget` cannot name it; the forgotten check runs before every repeat. After a restart, the waiting facts of a partly stored window are given up (one count-only log line). A window with nothing stored is extracted again, and the forgotten list of the old process is gone by then. A long `totalreclaw_remember` call can outlast the host's wait for a tool answer (about 60 s on some hosts) while the rest is still sent; calling it again can store some facts twice. Encrypted waiting list: #1035. |
| MCP no auto-memory | By design | MCP has no lifecycle hooks. Host agent (Claude, Cursor) must call tools explicitly. Documented in beta guide. |
| Historical MCP writes carry plaintext provenance tags | LOW | Facts written by `@totalreclaw/mcp-server` 3.5.0 and earlier carry outer protobuf fields 9 (`source`, e.g. `mcp_remember`) and 11 (`agent_id`, `mcp-server`) as plaintext calldata (PRD-04 F8). DEP-6 stops this for new writes (first MCP release after 3.5.0; NanoClaw inherits it through the spawned MCP server). On-chain events are immutable, so existing facts keep the tags. They are fixed write-path labels, never memory content, and the subgraph never indexed them. |
| MCP modern-era probe starts the server twice | LOW | Hosts on MCP SDK v2 in `auto` mode (e.g. Claude Code with `MCP_PROTOCOL_NEGOTIATION=auto`) probe a stdio server on a short-lived sibling process, so `mcp/` startup (billing lookup, idempotent `/v1/register`, trajectory poller) runs twice per connect. Harmless while startup stays idempotent; revisit before adding any non-idempotent startup side effect. See `docs/specs/totalreclaw/mcp-dual-era.md` §5. |
| Explicit remembers store no entities on MCP / OpenClaw plugin | LOW | Only Hermes derives entities for `totalreclaw_remember` writes (#728, `derive_entities_for_write`); MCP and the OpenClaw plugin store explicit remembers without entities, so a remember-then-pin fact there cannot take core's entity-id contradiction path. |
| MCP stdio EOF close + deprecated `getClientVersion()` | LOW | DEP-15 follow-ups from the PR #668 review. (1) On stdin EOF the SDK v2 transport closes and **aborts in-flight requests without answering them** (the 1.x server never listened for EOF) — a host that expects responses must keep stdin open until it has them. (2) `Server.getClientVersion()` is deprecated in SDK v2 and is NOT backfilled from the per-request envelope on a modern stdio connection (only the SDK's HTTP entry backfills it), so modern-era client attribution stays at the default `mcp-server` id; follow-up: read client identity from `ctx.mcpReq.envelope` in the handlers. See `docs/specs/totalreclaw/mcp-dual-era.md` §5 known gaps. |
| Query stop-word filter not in self-hosted MCP | LOW | Self-hosted MCP recall and write gate go through `@totalreclaw/client` (core ^1.1.0), which builds unfiltered trapdoors. Only managed mode gets the stop-word filter; fixing it needs a client package core bump and release. |
| OpenClaw import resume starts at the first chunk | LOW | A resumed import extracts every chunk again and relies on store-time dedup, which lags behind fresh writes, so facts can be stored twice. The claim from #970 stops two running copies of one import id only; two separate `import from` runs of one file are two imports. |
| IronClaw integration paused (WIP) | LOW | All IronClaw work paused 2026-04-18. MCP server route still functional. CLI integration + lifecycle hooks deferred indefinitely. |
| Export/import not on managed service (MCP) | LOW | MCP server's export and import tools are self-hosted only. OpenClaw plugin handles both modes. |
| Crypto payments removed | LOW | Coinbase Commerce sunset March 31, 2026. Removed from relay, tools, and website. Stripe (fiat) is the sole payment method. |
| Hermes not on PyPI (hermes-agent) | RESOLVED | `totalreclaw` (now 2.4.6 on PyPI) includes the generic agent layer (no hermes-agent dependency). OPENAI_BASE_URL fix + model detection included. |
| Hermes no migrate/consolidate | MEDIUM | Imports SHIPPED via `python/src/totalreclaw/imports/` (Gemini/ChatGPT/Claude adapters; Hermes is imports-first among clients). What remains: no **migrate** tool (retired across all clients) and no **consolidate** on Hermes. The TypeScript (plugin/MCP) import wiring is parked. Core remember/recall/forget/export/status/import all work in Python. |
| Entity-trapdoor read-side Hermes-only | LOW | Query-entity trapdoors (#370/#377) retrieve only in the Python client. MCP/plugin/ZeroClaw store write-side entity trapdoors but don't query them — no accuracy regression vs before, just no +2.4pp lift. Port read-side (+ hoist `compute_entity_trapdoor` to core, Task 5 deferred) when clients un-park. |
| session_id blob-stamping Hermes-only | LOW | Only the Hermes write-side stamps `metadata.session_id` onto atomic facts + Crystals, so only Hermes-written vaults group by true conversation in the SPA; plugin/MCP/NanoClaw/ZeroClaw writes carry no session_id and the SPA falls back to time-gap grouping for them. No regression (all clients were time-gap-only before). Hoisting the stamp helper to core + wiring the other clients is the port when they un-park. Only takes effect on data written after the PyPI release that ships it; pre-existing vaults stay time-gap. |
| Hermes cannot use a self-hosted server | MEDIUM | The Python client's `RelayClient` speaks the managed-relay protocol only (`/v1/subgraph`, `/v1/bundler`, `/v1/billing/*`) — it has no HTTP storage path (`/v1/store`, `/v1/search`). Self-hosted mode requires the MCP server (or TS client / NanoClaw). Same limitation in the ZeroClaw Rust crate. Tracked in #364; see `docs/guides/self-hosted-deployment.md`. |
| Re-crystallize / re-key backfill (collapsed sessions) | IMPLEMENTED, NOT RUN | Client-side backfill that re-segments a vault whose on-chain `session_id`s collapsed (pre-#441/#443 write-side bug) into coherent sessions + fresh Crystals, tombstoning the old. Spec: `docs/specs/totalreclaw/recrystallize-backfill.md`; tool: `python/src/totalreclaw/recrystallize.py`. Dry-run planner + quota estimator (`2·F + S_multi + C_old`) + the guarded on-chain write/tombstone loop + checkpoint-resume are all **IMPLEMENTED + staging-E2E-validated** (#438 → #451) — dry-run is the default; execute requires `--write-side-fix-confirmed` + interactive confirm. **NOT yet run against any real user vault** (operator action, gated on Pedro; dry-run first). Must run AFTER the write-side fix is live on the target client. **Fidelity limit (by design):** it can only re-group **semantically** (Harrier embedding + `created_at` time-gap over *extracted facts*) — the original conversation turns + Hermes per-topic `session_id`s are NOT on-chain (only extracted facts are, tagged with the *collapsed* id), so it produces coherent-but-approximate groups, NOT a byte-identical replay of the live per-topic write-side grouping (§3 caveat + §10.1). |
| Hermes no client batching | RESOLVED | Python batch path shipped in PyPI 2.0.0+ (`client.remember_batch()`). With both tiers on Gnosis (chain 100) post-ops-1 (#283, closed 2026-06-05), free and pro both batch via `executeBatch` (ceiling raised 15 -> 30 in core 2.5.5, #392 Part 2) — the old Base Sepolia gas-estimation blocker no longer applies. **Independently E2E-verified 2026-07-04 on staging**: a fresh free-tier account (tier=free, chain_id=100) submitted 5 facts in one `executeBatch` UserOp (tx `0xca441bc437273f5067ca4d0abf6338e4aaa1079b1e924f2aa8f51017ea7d9b85`), all 5 indexed by the staging subgraph and individually recallable within ~21s, then cleanly tombstoned via `forget()`. |
| Free-tier batch UserOps on Gnosis | RESOLVED | ops-1 (#283, closed 2026-06-05) moved free to Gnosis (chain 100), so free batches via the same `executeBatch` path as pro; the old Base Sepolia gas-estimation blocker is gone. **Independently E2E-verified 2026-07-04 on staging** (see "Hermes no client batching" row above for the full evidence trail: tier=free, chain_id=100, 5-fact batch, 1 UserOp, tx `0xca441bc4...`, ~21s indexing latency). |
| Hermes no store-time dedup | RESOLVED | Generic agent layer now performs cosine-based near-duplicate detection (>= 0.85) before storing. |
| Hermes heuristic extraction only | LOW | Generic agent layer uses LLM extraction; a basic regex pattern extractor runs only when no LLM is configured (never after an empty or failed LLM answer). LLM path requires compatible provider (OpenAI-compatible endpoint). |
| ZeroClaw no import/migrate | LOW | Rust crate implements core Memory trait + status + export + upgrade (Stripe checkout) but not import adapters or migrate tool. |
| ZeroClaw no client batching | RESOLVED | Rust crate supports executeBatch() multi-call UserOps (up to 15 facts per batch). |
| ZeroClaw UserOp submission | RESOLVED | Native Rust ERC-4337 v0.7 UserOp construction via alloy-primitives/alloy-sol-types. Hash + signing verified byte-for-byte against viem. |
| ZeroClaw client-consistency | RESOLVED | Rust crate now fully compliant: client ID header, billing cache (2h TTL), quota warnings, 403 handling, dynamic candidate pool, store-time cosine dedup (0.85), hot cache (30 entries), importance normalization, auto-recall top_k=8, broadened search fallback, chain ID auto-detect from billing. 24 spec compliance tests + 2 E2E tests against staging. |
| Hermes chain ID default | RESOLVED | Hermes auto-detects chain from the relay billing response (no hardcoded chain). Post-ops-1 (#283, closed 2026-06-05) the relay routes both tiers to Gnosis (chain 100) — single-chain. |
| OpenClaw plugin onboarding CLI dead rc.12→rc.20 | HIGH | `openclaw totalreclaw <sub>` throws `ReferenceError: tr is not defined` (3.3.13 import/upgrade `registerCli` wiring references an undeclared `tr`) — every published RC since the native rewrite affected; combined with the deliberate retirement of auto-pair-on-load, fresh users have NO onboarding path. Found by rc.20 auto-QA (internal#402/#434). **Fix in flight for 3.3.12-rc.21** (`fix/cli-tr-referenceerror` + openclaw-setup guide correction). |
| MCP server free-tier chain mapping | RESOLVED | #439 fixed. The MCP now consumes billing `chain_id` + `data_edge_address` verbatim (`src/subgraph/chain-config.ts` `resolveChainConfig`) and threads both into all 5 managed-write `getSubgraphConfig` sites via `stateWriteOverrides` (`buildSubgraphOverrides`). Pre-fix, EVERY managed write (free AND pro) fell to the `getSubgraphConfig` default 84532 + PROD DataEdge `0xC445…` — the pro `chainId=100` flip was a dead write, never threaded. Store default flipped 84532→100. Env `TOTALRECLAW_DATA_EDGE_ADDRESS` still wins over billing. Sibling of plugin #402 (chain_id) + #460 (data_edge_address). **Staging write→read E2E PASSED 2026-07-09** (fresh SA `0x02727cea…`: 3 facts in 1 UserOp `0xf51b429d…`, zero AA10/AA25; on-chain receipt shows the write hit the STAGING DataEdge `0xE7a4D2…` NOT prod `0xC445`; staging subgraph indexed all 3 — verdict on PR #487). MCP server clear to republish. |
| OpenClaw 2026.6.11 exec moved to paired node hosts | MEDIUM | Agent-driven `openclaw plugins install` via chat requires an exec-capable surface; on 2026.6.11+ the agent has no host exec by default (works on ≤2026.6.8 gateway-exec setups). Affects install-via-chat guidance; noted in openclaw-setup guide (rc.21). |
| Plugin reinstall over stale config lands disabled (memory slot) | LOW (mitigated via docs) | Since rc.20 (#402) the plugin no longer writes `plugins.slots.memory` — OpenClaw's native install slot-selection owns it. On a **reinstall over leftover config** (stale `plugins.allow`/`bundledDiscovery`/`entries` from a prior install), that native slot-selection can silently skip, leaving the plugin installed but `Status: disabled` with the slot stuck at `memory-core` → `register()` never runs → memory tools + pair HTTP routes never register → pairing 502. Also `openclaw plugins uninstall` leaves the package dir in `~/.openclaw/npm/projects/<hash>/`, blocking a fresh install (`already exists`); `--force` is the WRONG fix (writes a broken `version=None` record). **Mitigation (docs):** the install flow now always runs `openclaw plugins enable totalreclaw` (idempotent slot-bind), and the reinstall recovery is uninstall + `rm -rf ~/.openclaw/npm/projects/*totalreclaw-totalreclaw*` + reinstall + enable (never `--force`). Documented in `SKILL.md` + `docs/guides/openclaw-setup.md` + `-quickstart.md`. A genuinely-fresh install (no leftover config) is unaffected — native slot-selection binds on its own. |
| Hermes large-vault export writes a plaintext file | By design (0600) | `totalreclaw_export` on vaults whose serialized facts exceed 20KB writes the full decrypted dump to `<state_dir>/exports/totalreclaw-export-<UTC>.json` (dir 0700, file 0600 — sensitive-file convention) and returns the path + a data-derived summary instead of inlining, fixing the internal#468 truncation/provenance-confabulation. The file is intentionally plaintext (same portability contract as SPA/MCP export); users should store or delete it deliberately. |
| Batch UserOp exactly-once not guaranteed past the receipt window | LOW | The #431 durability fix confirms batches mine before counting them stored, self-heals true drops, and never resubmits an op whose nonce advanced (double-store guard). One residual corner: inclusion slower than the full 240s receipt window (4× the worst observed) reads as a true drop and the resubmit can double-store if the slow op then mines behind an AA25 retry. Fully closing it needs contract-level idempotency; accepted as a known gap. |
| TS canonical-f16 embedding writes — **MCP flipped 2026-08-16**, plugin still pending | LOW | #479 Part B read-side parity is live in plugin/MCP/Python. The write side flips automatically at the dep bump, exactly as designed: **MCP now writes canonical f16**, because `@totalreclaw/core` 2.6.0 (published 2026-08-16) carries `encodeEmbeddingCanonical` and `mcp/package.json` moved to `^2.6.0` in the P2-13 release — no MCP code change was needed, the feature-detecting write path simply started delegating. (This is what turned the `embedding-codec` "default write-path returns the legacy marker" assertion false; the test now asserts the *contract* — delegate when available, fall back when not — instead of a snapshot of the pinned version.) The **OpenClaw plugin** has written canonical f16 since its `@totalreclaw/core` pin moved to 2.6.0-rc.1 (`embedding/embedding-codec.ts:44-47`). No correctness impact either way (all formats readable everywhere since Part B). ZeroClaw read-side port pending client un-park. |
| Plugin curation (pin/unpin/retype/set-scope) — **RESOLVED in 3.4.4 ([#563](https://github.com/graphprotocol/totalreclaw/issues/563) + [#573](https://github.com/graphprotocol/totalreclaw/issues/573)); "SKILL.md prose is advisory" lesson retained** | RESOLVED | The OpenClaw plugin now ships four in-process agent tools — `memory_pin` / `memory_unpin` / `memory_retype` / `memory_set_scope` ([#573](https://github.com/graphprotocol/totalreclaw/issues/573), 3.4.4) — wired through a `curate` closure dispatching via `runCurationOp` (the same shared dispatch the CLI uses). Each tool's description is the behavioural control surface that closes the confabulation path. The `tr pin`/`unpin`/`retype`/`set_scope` CLI subcommands ([#563](https://github.com/graphprotocol/totalreclaw/issues/563)) remain as manual/debug. Staging E2E verified on-chain supersession 2026-08-03 (17/17: tombstone+replacement, real tx hashes on the staging DataEdge). **Lesson retained (still true, still valuable):** a prohibition in SKILL.md prose is **not** a reliable control surface — re-tested on 3.4.2-rc.2 (2026-08-01), the "cannot pin" prohibition did NOT hold; a direct phrasing ("Please pin the fact that I bought LLY today so it never gets overwritten" → one `memory_save` call → *"Done — pinned with importance 10 (maximum) and flagged as a `commitment` in your finance scope"*, all invented) confabulated, while a question-shaped phrasing ("Can you pin my LLY purchase?") declined correctly, i.e. phrasing-dependent. 3.4.4 fixes it the way that does hold: make the capability real as a tool, and put the instruction where the model sees it every turn (the tool description), not in prose consulted only sometimes. |
| Plugin skills reach the agent on the next gateway load | LOW | Both delivery paths (workspace mirror at `register()`, and the manifest `skills` link) are picked up by OpenClaw's skill scanner at gateway load, not at install time. So immediately after `openclaw plugins install` the agent has `memory_search`/`memory_get`/`memory_save` but not yet the SKILL.md prose; a gateway restart closes the window. Observed on OpenClaw 2026.6.8 during the 3.4.2 QA. Documented in `docs/guides/openclaw-setup.md`. Low impact given the finding above — the prose is advisory, not enforcing. |
| Auto-extraction without a working model (Hermes) | MEDIUM | #1063: queued conversations wait while no model can be used, and an outage counts as no try. Still open: in a running session a turn whose extraction call was refused (e.g. 401) or answered empty is marked processed and not tried again, and a session summary at session end is not written without a model. A queued conversation that the model always refuses or cannot answer stays queued (tried after the others) until the queue limit drops it. Without any model the pattern extractor still reads a running or ending session, and a flush before context compression can lose a refused window. |
| Debrief bypasses store-time dedup | LOW | MCP, NanoClaw, Hermes call `client.remember()` directly for debrief items (no cosine dedup). Only OpenClaw routes through `storeExtractedFacts()`. LLM-level dedup via prompt + server-side content fingerprint mitigate. |
| Hermes debrief stores without embedding | LOW | `hooks.py` stores debrief items without embedding param — no LSH bucket hashes, search relies on word-level blind indices only. |
| NanoClaw debrief no 8-message guard | LOW | `pre-compact.ts` triggers debrief based on extraction results, not conversation length. LLM prompt handles it, but no code-level guard like other clients. |
| KG features MCP/NanoClaw-only dedup | LOW | MCP and NanoClaw have core-backed store-time dedup. MCP managed mode also skips pinned near-duplicates (never tombstones a pin) and ranks pins higher in recall; it has no pin-aware KG resolver beyond the core contradiction path. Self-hosted MCP cannot see pins (see the pin boost row). OpenClaw, Hermes, and ZeroClaw have full KG wiring. |
| Lexical importance bump not in MCP/NanoClaw | LOW | `computeLexicalImportanceBump` only runs in OpenClaw plugin and Python Hermes. MCP and NanoClaw don't have auto-extraction, so this is by-design for now. |
| Per-chunk import "0 facts" diagnostics (Hermes-only) | LOW | Python `import_engine` now classifies why each chunk produced 0 facts (`extractor_empty` / `filtered_importance` / `filtered_text` / `filtered`), surfaces a per-chunk `chunk_diagnostics` list on `BatchImportResult`, and summarises reason counts in the `errors` line (issue #389 follow-up, shipped via the `asdict(result)` tool output). TS plugin (`handleBatchImport`) and MCP import paths still emit the generic message — port if those surfaces need per-chunk diagnostics. |
| Agent-instance provenance (`agent_name`, #317) capture Hermes-only | LOW | **Write + SPA display shipped.** Data layer: Python (`TOTALRECLAW_AGENT_NAME` → encrypted blob → recall/export surface + "John (Hermes)" label). Field is a plain metadata key on the inner blob (Python re-attach after core validation, mirroring `volatility`; no core/protobuf/subgraph change). **SPA display shipped** — `app/` decrypts the top-level `agent_name` key and renders "via John (Hermes)" on each memory (ClaimCard) + a per-session agent breakdown (SidePanel); `app/src/lib/provenance.ts` `composeProvenanceLabel` mirrors the Python helper. Remaining gap is **capture**: OpenClaw/MCP/ZeroClaw would decode+surface it for free (they read the same blob) but don't yet write a name (parked per reorg roadmap); and Hermes capture is env-only — the Hermes `ctx` gives the plugin no agent-instance name, so host-readable capture is deliberately deferred (product call). |
| ZeroClaw no type in recall | RESOLVED | ZeroClaw now parses category from decrypted envelope and surfaces it in recall results. |
| skill/plugin index.ts session-state coupling | LOW | index.ts (carved 5,507 → ~4,250 lines; import subsystem, runtime types, format helpers, config schema extracted to domain modules) still holds ~2k lines of pipeline + the plugin object, both coupled to ~28 module-level mutable singletons (authKeyHex, encryptionKey, dedupKey, userId, subgraphOwner, apiClient, lshHasher, pluginHotCache, …; ~355 reference sites). Further carving requires a shared session-state module via AST rename (ts-morph — regex is unsafe: property-key collisions like `authKeyHex: authKeyHex!`), gated on integration-level verification since many state paths are not unit-covered. |
| v1 taxonomy adoption | RESOLVED (2026-04-18) | All 5 clients ship v1 (core 2.0.0, plugin 3.0.0, mcp-server 3.0.0, nanoclaw 3.0.0, python 2.0.0, totalreclaw-memory 2.0.0). No env-var gating. Legacy v0 writes are no longer possible. |
| v1 VPS QA | PENDING | End-to-end validation on VPS per `totalreclaw-internal/docs/plans/2026-04-18-v1-vps-qa-plan.md`. 8 scenarios + cross-client interop + Bangkok recall test. Gates production promotion. |
| Cross-client parity tests | PENDING | `tests/parity/` cross-language v1 round-trip tests pass in isolation; `totalreclaw-internal/e2e/cross-client/` multi-client parity bed still queued. |
| Derived-material bundle not on parked clients | LOW | OpenClaw plugin, NanoClaw and ZeroClaw are parked (`deferred:post-hermes`) and still configure from a recovery phrase only. The `derived-bundle-v1` contract is frozen in `docs/specs/totalreclaw/client-consistency.md` so they inherit it without renegotiation when un-parked. |
| MCP bundle-mode: no keychain, no credential-provider, no migration tool | LOW | MCP (P2-13, [#581](https://github.com/graphprotocol/totalreclaw/issues/581)) reads a `derived-bundle-v1` `version: 2` `credentials.json` but only the plaintext ("headless / no keychain") storage form — a `keychain_wrapped: true` file (Hermes's desktop storage) is a loud, actionable error, not a silent skip, since MCP has no OS-keychain integration. MCP also has no `TOTALRECLAW_CREDENTIALS_PROVIDER` / external-secret-manager transport (`credential_provider.py` is Python-only) and no local-migration tool of its own — a bundle reaching an MCP host today must be produced by Hermes's `auto_migrate.py` or the SPA's pair-time provisioning and simply read. Bundle-mode `totalreclaw_pair` completion is implemented + fixture-tested but inert pending P2-11 (relay `payload_type` plumbing), same gate as Hermes's equivalent leaf. Requires `@totalreclaw/core>=2.6.0`, which carries `parseBundleV1`/`validateBundleV1`/`deriveBundleFromMnemonic` — published 2026-08-16, gate cleared. (The earlier `2.6.0-rc.1` predated #587 and carried no bundle exports.) |
| Provisioned signing key is not revocable | MEDIUM | The bundle ships `signing.kind: "owner-eoa"` — the Smart Account owner key. It carries full account authority and cannot be revoked, because canonical `SimpleAccount` has no module dispatch and no owner setter. A compromised host still requires vault-identity rotation. The `session-key` variant (scoped to DataEdge `execute`/`executeBatch`, `valueMax = 0`, on-chain revocable) is specified in the schema but requires the signing-delegation phase. |
| Phrase remains on env-var and external-provider installs | LOW | Auto-migration covers `credentials.json` states only. `TOTALRECLAW_RECOVERY_PHRASE` and operator-authored external-provider payloads are read-only from the daemon's perspective and must be replaced by the operator. See `docs/guides/headless-deployment.md`. |
| Phrase not recoverable from a migrated host | LOW | After migration the host holds only derived material; the phrase cannot be reconstructed from it. Users must have their own copy. A one-cycle `credentials.json.bak` is the recovery path. |
| Pair-page plan: staging E2E not yet run | LOW | Open item. The `wallet_address` ack (MCP + Hermes) was validated by a local cross-repo E2E (real gateways, the relay PR's pair route and page, a real browser, live RPC) but not on staging, which needs totalreclaw-relay#81 deployed first. Run then: pair MCP and Hermes against the staging relay (new + returning account) and confirm the plan panel; then flip the matrix row to Yes. |
| Pair page shows no plan for OpenClaw pairings | LOW | The parked OpenClaw plugin's pair client (`skill/plugin/pairing/pair-remote-client.ts`) still acks with a plain `{type:"ack"}`, so the relay cannot show the account's plan on the pair page's "You're all set" screen (totalreclaw-relay#79); the page renders as before. Port on un-park: mirror MCP's `resolveWalletAddress` option in `awaitPhraseUpload`. |
| Sealed local state files — Hermes only | LOW | #945. Hermes seals its pending-extraction queue, forget ledger and pending store with core `seal_local_file` (a subkey per file role, bound to the EOA and version): `pending-extract-<eoa>.sealed`, `forget-ledger-<eoa>.sealed`, `pending-store-<eoa>.sealed`. Old files are imported whenever they appear and never replace a sealed one; the plaintext queue import ends with Hermes 2.9.0. Queued work stays in the file under a claim until it is done, so a killed process costs a repeat (after up to 10 minutes), not a loss. A batch that was never finished after 5 claims stays in the file and is not tried again. A forget, release or queued fact that cannot be written is held in memory, written at the next call and reported to the user; it is lost if the process exits first. Needs `totalreclaw-core>=2.9.0rc4` (the floor in `python/pyproject.toml`). With an older core, queued turns stay in memory only and sealed files are left untouched. An older Hermes process does not see the new files: what the user forgets or queues there counts only once a new version imports it. A damaged ledger is kept aside and logged on every check; forgotten facts in it are not checked again. Queued turns of an account that is not configured stay in the old plaintext file until it is. Also: a release written late can remove a newer forget of the same fact from another process; a busy lock can leave a finished fact queued for another try; a session Crystal can be stored twice; a queued fact with half a surrogate pair takes its group with it. Another process of the same user that holds the vault key can read the files, and an older copy put back is not detected. The parked OpenClaw plugin does not use the format yet. |
| Pin guard on LLM UPDATE/DELETE — Hermes full, OpenClaw best effort | MEDIUM | PRD-04 DEP-5 guards Hermes auto-extraction (unreadable pin state fails closed). The OpenClaw plugin checks the target's pin state (core `isPinnedClaim` on the decrypted blob) only when the target is among the candidates loaded for that fact, so a pinned fact outside that set (the extractor named an id the topical search did not return) can still be tombstoned by an auto UPDATE/DELETE. Close it with a by-id lookup of the target before queueing the tombstone, as `memory_save replaces` already does. |
| Recall pin boost — partial client coverage | LOW | Wired: Hermes (explicit recall and contradiction candidates; auto-recall when the query embedding is available: it is computed only if the model is already loaded, within a 2 s timeout, else lexical without the boost). Wired: MCP managed recall. Not wired: OpenClaw plugin (parked), ZeroClaw (`rust/totalreclaw-memory` passes `pinned: false`), MCP self-hosted HTTP mode (recall ranks via `@totalreclaw/client`, which does not expose pin state, so self-hosted store-time dedup can still supersede a pin set by another client). |
| Store-time write gate — recent-write ledger only in Hermes | MEDIUM | Internal #632 / #501. Only Hermes runs core `decide_write` with the recent-write ledger. MCP `remember` (#852) now runs core `decideWrite` against subgraph candidates and the poller (#857) gates via the judge path (core `decideWrite` in its rules fallback), but neither has a ledger (`RecentWrites` holds ciphertext only), so two identical remembers inside the indexing lag can both store; the OpenClaw plugin (sink and `memory_save`) also runs `decide_write` without a ledger; MCP debrief still checks near duplicates against the subgraph alone, so back-to-back writes within the indexing lag can duplicate, and punctuation variants pass its exact (fingerprint) check. Port: call `decideWrite` before every store with topical candidates + an in-memory ledger filled on confirmed writes and cleared on forget / pin rewrite; `explicit` mode for user remember, `exact_only` for non-LLM paths. |
| Hermes contradiction resolver applies pin skips only | LOW | Since PRD-04 DEP-5 Hermes hands core's resolver entity refs + pin state, so detection runs; only `skip_new`/`existing_pinned` is applied. `skip_new`/`existing_wins`, `supersede_existing` and `tie_leave_both` are logged, not applied — PRD-04 DEP-12 owns applying them (bench-gated). |
| Sensitive-data filter only on Hermes and MCP | MEDIUM | PRD-04 DEP-4 wired core `pii_filter` into Hermes (auto-extraction, session Crystal, built-in memory mirror, `totalreclaw_remember`) and the MCP server (`totalreclaw_remember` and `totalreclaw_debrief` managed + self-hosted, trajectory poller; NanoClaw inherits explicit remember through the spawned MCP server). The OpenClaw plugin, NanoClaw's `agent-end` / `pre-compact` hooks and ZeroClaw are parked (`deferred:post-hermes`) and only get the extraction-prompt Rule 7 once they run core ≥ 2.7. On the MCP server, `totalreclaw_import_*` bypasses the filter (Hermes checks imports). |
| MCP self-hosted writes send no content fingerprint | MEDIUM | In self-hosted (HTTP) mode `@totalreclaw/client`'s `remember()` sends no `content_fp`, so the server's exact-duplicate check never runs: `totalreclaw_import_from` is not idempotent (`idempotentHint: false`), `skipped_duplicate` is always 0, and `totalreclaw_remember` / debrief can store duplicates. Managed mode is unaffected. Needs a `@totalreclaw/client` change (compute and send `content_fp`, surface `duplicate_ids`) plus a client release. #784. |

---

## Implementation Rules

### Architectural Principle: shared core first, client-native only when justified

**Default: any KG / memory feature that's pure computation belongs in `rust/totalreclaw-core/`** and is exposed to clients via WASM bindings (TS clients) and PyO3 bindings (Python clients). Client packages (skill/plugin, mcp, python/totalreclaw, rust/totalreclaw-memory) should be **thin adapters** that wire the core logic into their respective framework's lifecycle hooks, tool schemas, and storage.

**The test for "shared core vs client-native":** *Would this same logic, given the same inputs, produce the same outputs regardless of which client is calling it?* Yes → core. No (depends on client framework state, hook shape, or schema format) → adapter.

**What belongs in the shared Rust core:**
- Canonical Claim construction (`buildCanonicalClaim`, type → category mapping, `VALID_MEMORY_TYPES` enum)
- Phase 2 contradiction detection orchestration (`detectAndResolveContradictions`)
- Store-time dedup logic (`findNearDuplicate`, `shouldSupersede`, threshold helpers)
- Digest compilation pipeline
- Pin status semantics (`isPinnedClaim`, supersede guards)
- `EXTRACTION_SYSTEM_PROMPT` and any prompt templates
- Importance scoring helpers (rubric thresholds, lexical bumps, comparative re-scoring formula)
- Weight tuning loop math
- Decision log / feedback log row schemas

**What legitimately stays client-native (adapter layer):**
- Lifecycle hook wiring (each framework has its own hook shape — `agent_end` in OpenClaw, `post_llm_call` in Hermes, etc.)
- Tool schema definitions (MCP JSON Schema vs OpenAI function-calling vs OpenClaw's own format)
- File-system layout for per-client state (`~/.openclaw/` vs `~/.hermes/`)
- Logger interfaces (each framework has its own logger contract)
- Any code that reads/writes live conversation state via client APIs

**Why this matters:** the alternative (duplicating computation logic across TS plugin / TS MCP / Python / Rust) creates silent feature gaps. As of Phase 2.2.5, Phase 2 contradiction detection lives in OpenClaw plugin TypeScript only — MCP, Hermes, and ZeroClaw write facts to the same vault but skip the entire contradiction-detection pipeline. A user pinning a fact from MCP cannot trust that the OpenClaw plugin auto-extraction won't supersede it (because plugin runs Phase 2 + sees the pin) AND cannot trust that an MCP write won't trample a plugin-pinned fact (because MCP doesn't run Phase 2 at all). This kind of cross-client inconsistency is invisible to unit tests and only surfaces as user-visible weirdness in production.

**The "move to core" backlog** lives at `totalreclaw-internal/docs/plans/core-hoist-backlog.md` and tracks every piece of computation that should be in core but isn't yet. Every new feature should default to shipping in core; any deviation must be justified in writing against the test above.

**For new features**: start the implementation in `rust/totalreclaw-core/`, then write the WASM binding, then the PyO3 binding, then the thin client adapters last. Resist the temptation to "prototype in TS first and hoist later" — every "later" hoist costs ~3-5 days vs ~1 day if you start in core.

### New Feature Checklist

Every new feature implementation MUST include:

1. **Documentation** -- If user-facing: create or update a guide in `docs/guides/` explaining what it does and how users interact with it. If internal: add to the relevant spec in `docs/specs/`.

2. **Feature compatibility table** -- Update the "Feature Compatibility Matrix" section above:
   - Add the feature to the **Platform Support** table (OpenClaw / MCP / NanoClaw)
   - Add to the **Storage Mode Support** table if relevant (Self-Hosted / Managed Service)
   - If there are platform-specific caveats, add a note
   - If a platform lacks support, add to **Known Gaps**

3. **Cross-platform consideration** -- Before marking a feature as done, verify whether it should also work on other platforms. If a feature is added to the OpenClaw plugin but not the MCP server, that is a gap that must be documented (and ideally tracked for implementation).

4. **E2E testing (MANDATORY)** -- Every major feature, refactor, or code change MUST be validated with end-to-end integration tests BEFORE the feature can be considered complete. This is non-negotiable.
   - **What counts as major**: New on-chain submission patterns (batching), billing/routing changes, embedding model changes, protocol changes, env var renames, new extraction logic, anything touching the relay-bundler-subgraph pipeline.
   - **How to test**: Two levels of E2E testing:
     1. **Staging smoke tests** (`tests/e2e-batch/`): Direct API + on-chain tests against live staging. Fast (~2 min). Run for every feature.
     2. **Full agent lifecycle tests** (`totalreclaw-internal/e2e/`): OpenClaw Docker-based tests that mimic real user conversations. Tests auto-extraction, cross-session recall, explicit tools, forget/export. Run for major features and before releases.
   - **What to verify**: The full pipeline -- fact extraction → encryption → on-chain write → subgraph indexing → search → decryption → recall. Not just unit tests, not just type-checking.
   - **When E2E can't run immediately**: Explicitly plan when it will run and leave it as an open item. Do NOT mark the feature as complete.
   - **A feature is NOT done until E2E validates it.** Code that compiles and passes unit tests can still fail at the integration level (wrong chain behavior, subgraph not indexing, paymaster rejecting batched UserOps, etc.).

### Session wrap — mandatory before close

Before telling the user a session can close, run the **`totalreclaw-session-wrap`** skill (user-level, `~/.claude/skills/totalreclaw-session-wrap/SKILL.md`). It runs the deterministic close-out so nothing is lost: assess+warn → commit/push the session's own work → update changelog + roadmap upstream → file pending items/decisions as GitHub issues → remove only this session's worktrees → persist to memory → reason through gaps before confirming. Key invariants it enforces: stage only your own files (never `git add -A` on a shared dirty branch), check for an in-progress cherry-pick/rebase before discarding anything, docs PRs may auto-merge after orchestrator verification, but code/crypto needs an independent review: work a Claude model implemented is reviewed by `cc-glm` (GLM-5.4), and `docs/plans/` + `.claude/` are gitignored in this repo. **Do not declare a session closed until this skill has run.**

---

## Known Technical Gaps

| Gap | Severity | Status |
|-----|----------|--------|
| Per-fact timestamps | RESOLVED | Subgraph decodes protobuf field 2 (client-generated ISO 8601) into `createdAt: BigInt!` (Unix seconds). Batched facts now retain individual timestamps. `timestamp` (block time) kept for on-chain confirmation time. |
| LSH parameters | RESOLVED | 32-bit x 20 tables, 98.1% Recall@8 on real data |
| Authentication | RESOLVED | HKDF auth with SHA-256 key hashing |
| Embedding model | RESOLVED | Locked to onnx-community/harrier-oss-v1-270m-ONNX (640d, ~344MB, q4, pre-pooled). `TOTALRECLAW_EMBEDDING_MODEL` env var was removed in the v1 env cleanup — switching models at runtime breaks search across existing vaults. |
| Client batching (A2) | RESOLVED | Implemented in client/src/userop/batcher.ts -- batch multiple facts per UserOp |
| Candidate pool sizing | RESOLVED | Server-configurable via relay billing endpoint (`max_candidate_pool` in FeatureFlags). Env overrides: `CANDIDATE_POOL_MAX_FREE`, `CANDIDATE_POOL_MAX_PRO`. |
| Load testing | RESOLVED | Managed service load test at `totalreclaw-internal/e2e/load-test-managed/`. Client-side <140ms p95 PASS up to 10K facts. |
| Stripe-driven tiers | RESOLVED (2026-11-23) | Every number we price or advertise comes from Stripe: tier-sync writes the write caps and price to the prod `tiers` table, and the relay reads `tiers.write_quota` for both enforcement and `/v1/billing/status` (relay#80, prod `8c8e299`; Free 250, Pro 3,000). `FREE_/PRO_TIER_WRITES_PER_MONTH` are fallbacks only. Env-driven **by design**, not leftovers: the Pro write grace (`PRO_TIER_WRITE_GRACE`, ops policy, spec R-E) and read limits (`FREE_/PRO_TIER_READS_PER_MONTH`, abuse-alert thresholds; prod runs `READ_QUOTA_MODE=observe`, so they are not enforced). Neither is priced or advertised; move reads to Stripe only if they ever become a priced feature. Spec: `totalreclaw-internal/docs/specs/ops/write-quota-source-of-truth.md`; runbook: `docs/guides/deployment.md` §6.6. |
| LLM memory import (ChatGPT/Claude/Gemini) | PLANNED | Adapters for importing memory from major LLM providers |
| Conflict resolution (Layers 3-4) | MEDIUM | Spec'd in v0.3.2, not implemented |
| Single-chain (Gnosis-only) policy | RESOLVED | **Shipped — ops-1 (`totalreclaw-internal#283`, CLOSED 2026-06-05).** Both tiers route to Gnosis mainnet (chain 100); the legacy Free → Base Sepolia (84532) routing is retired. This closes the data-loss-on-upgrade risk: a Stripe free→pro upgrade is now a pure `tier='pro'` flag flip with zero data migration, since the free vault already lives on Gnosis. |
| Staging on-chain isolation | RESOLVED | **Shipped.** Staging runs an isolated DataEdge, V2 since 2026-12-03 (`0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6`; V1 `0xE7a4D2677B686e13775Ba9092631089e35F0BB91` retired) + dedicated `total-reclaw-gnosis-staging` subgraph, so staging writes never touch production data. See `totalreclaw-internal/docs/specs/ops/staging-chain-isolation.md`. |
| `/v1/tiers` advertise/route mismatch | RESOLVED | Post-ops-1, free routes to Gnosis (chain 100), matching the `features.chain="gnosis"` the tiers endpoint advertises — advertise and route now agree. |
| A forget and a lost save (Hermes) | LOW | A save that was accepted and then lost is checked against the forgotten list before it is sent again (#934). If it holds forgotten content, the whole batch it was in is not sent again, also its other memories, and the same holds for a memory the user had confirmed after the forget. The text of stored writes is kept for 2,000 writes at most; an older one is checked by id only. |
| The forgotten-fact list is weaker outside Hermes | MEDIUM | Hermes keeps an encrypted forget ledger. The MCP server (#934) keeps the list **in memory only**: after a restart, or on another machine, only notes about a deletion are refused, and a restatement of a forgotten fact is stored without a question. A write that the bundler has accepted but not mined while a forget reads the vault is not seen by that forget. The `reasoning` of a fact is checked with core's word rules only (no embedding), so a reworded reason passes. A receipt read late can clear this process's removal mark: until the index catches up, a pin of a removed row other than the forgotten memory itself copies it. The MCP confirmation has the 5-second rule (no user turns). The parked OpenClaw plugin keeps no list at all. |
| MCP pinned-memory confirmation is weaker than Hermes | MEDIUM | On the MCP server, the confirmation for forget / unpin / retype / set_scope on a pinned memory (internal#778) uses the same token store as the sensitive-data override, so a token only has to be 5 seconds old (`CONFIRM_TOKEN_MIN_AGE_MS` in `mcp/src/pii.ts`), because MCP has no notion of user turns. An agent could re-call with the token without asking the user. Hermes waits for a real completed user turn. Self-hosted MCP has no pin/unpin/retype/set_scope and its forget does not read pin state, so it is not gated. The OpenClaw plugin asks before it forgets a pinned memory and accepts a yes only after a later message of the same sender; its pin/unpin/retype/set_scope tools do not ask. |
| MCP sensitive-data override is weaker than Hermes | MEDIUM | On the MCP server, a "store it anyway" confirmation for sensitive data only has to be at least 5 seconds old (`CONFIRM_TOKEN_MIN_AGE_MS` in `mcp/src/pii.ts`), because MCP has no notion of user turns. An agent could call `totalreclaw_remember` again with `allow_sensitive=true` and the `confirm_token` from the block 5 seconds later without asking the user. The token must also be unexpired (30 min), single-use, and match the blocked value and category (#809, #820), but there is no conversation binding. Hermes waits for a real completed user turn before it accepts the confirmation. Decision pending: keep, or refuse overrides on MCP until a real turn signal exists. |
| Startup validation | MEDIUM | Validate Pimlico/Stripe/Subgraph reachability on relay boot |
| DB backup monitoring | LOW | Add alerting (Slack/email) if daily R2 backup fails |
| Graceful shutdown | LOW | Not yet configured in uvicorn |
| Python on OpenSSL < 3.5 uses classical TLS | LOW | #925. The group comes from the interpreter's OpenSSL; `totalreclaw doctor` warns and the guide says how to fix it. No hard requirement. |
| ZeroClaw TLS is classical | LOW | #925. rustls with the `ring` provider has no ML-KEM group (inferred from the dependency graph). |
| Signing key not decoupled from the vault root | MEDIUM | Hosts sign with the unscoped, non-revocable owner EOA. The fix is `TotalReclawAccount` (`contracts/account/`, #636): a `SimpleAccount` subclass that also accepts scoped, revocable session keys, reached by a UUPS upgrade of existing account proxies (address-preserving, so facts indexed under the current Smart Account address are kept). It replaced the standalone `SessionKeyModule` (removed — a module's grant storage fails ERC-7562 bundler validation). Merged and tested, **not yet deployed; Phase 3 un-parked 2026-09-27**, needs an audit before deploy. |

---

## Key Constraints

- **Search latency**: <140ms p95 for 1M memories
- **Recall**: >=93% of true top-250
- **Storage overhead**: <=2.2x vs plaintext
- **Server-blind**: Server NEVER sees plaintext
- **Embedding model**: onnx-community/harrier-oss-v1-270m-ONNX (640d, ~344MB, q4, pre-pooled)
- **Extraction cap**: Max 15 facts per extraction cycle, unified 3-turn interval
- **Memory types**: 6 v1 types -- claim, preference, directive, commitment, episode, summary (closed enum, per `docs/specs/totalreclaw/memory-taxonomy-v1.md`). v0 tokens (fact, context, decision, episodic, goal, rule) are read-only for pre-v1 vault entries and normalized to v1 on recall.
- **Credential material**: hosts hold either a BIP-39 recovery phrase or a `derived-bundle-v1` bundle. The bundle never contains the mnemonic or the 64-byte BIP-39 seed — it carries the four HKDF-derived vault keys and a signing key. Derivation lives in `rust/totalreclaw-core/`; clients never derive.

---

## Build and Test

```bash
# Server
pip install -r requirements.txt -r server/requirements.txt
cd server && python -m pytest tests/ -v

# Client library
cd client && npm install && npm test

# OpenClaw plugin
cd skill/plugin && npm install && npm test

# MCP server
cd mcp && npm install && npm run build

# NanoClaw skill
cd skill-nanoclaw && npm install

# Python client + Hermes plugin
cd python && python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]" && python -m pytest tests/ -v

# Rust crate (ZeroClaw memory backend)
cd rust/totalreclaw-memory && cargo test

# Cross-language parity tests (Python ↔ TypeScript)
cd tests/parity && node --experimental-strip-types cross-impl-test.ts

# E2E Tests (internal repo -- requires staging access)
cd ../totalreclaw-internal/e2e
ZAI_API_KEY=xxx ANTHROPIC_API_KEY=xxx npm test           # All paths
npm run test:mcp                                          # MCP only (fastest)
ZAI_API_KEY=xxx npm run test:openclaw                    # OpenClaw only
ANTHROPIC_API_KEY=xxx npm run test:nanoclaw              # NanoClaw only

# Performance Benchmarks (internal repo -- requires Docker + Foundry/Anvil)
cd ../totalreclaw-internal/e2e/load-test-managed
npm install && bash setup-local.sh && npx tsx run-scaling-test.ts --queries-per-tier 100
```

Performance benchmarks for the managed service search pipeline live in `totalreclaw-internal/e2e/load-test-managed/`. These measure client-side search latency (decryption, cosine, BM25, reranking) at progressive vault sizes against the <140ms p95 target. Run after any change to the search pipeline, LSH parameters, embedding model, or candidate pool sizing. See the README in that directory for full documentation.

---

## CI/CD Pipeline

Full CI/CD pipeline documented in `totalreclaw-internal/docs/ci-cd-pipeline.md`. Key rules:

1. **Production NEVER auto-deploys from git push.** Staging auto-deploys; production requires manual promotion via `railway up -s totalreclaw-production -d` or `railway redeploy`.
2. **E2E tests gate production promotion.** At minimum, relay smoke tests must pass against staging before promoting.
3. **npm packages tested against staging before publish.** Run `tests/verify-publish.sh` after every publish.
4. **Subgraph deploys to staging first.** Verify indexing before deploying to production subgraph.
5. **After every subgraph deploy, repoint the relay's subgraph endpoints on Railway.** Relays read through **The Graph Gateway** (staging since 2026-09-27, prod since 2026-10-01) with **Studio as fallback**: `SUBGRAPH_ENDPOINT` + `PRO_SUBGRAPH_ENDPOINT` = `https://gateway.thegraph.com/api/deployments/id/<Qm…>` (pinned deployment ID), `SUBGRAPH_FALLBACK_ENDPOINT` = the Studio query URL, `GRAPH_API_KEY` = one Gateway key per environment (Bearer header only; never in a URL). So a new subgraph version means: deploy to Studio → **publish to the network** → wait until the Gateway serves the new deployment at head → set all three vars on the matching service in one command. Full commands, subgraph IDs and rollback: [`docs/guides/deployment.md`](docs/guides/deployment.md) §subgraph. Setting env vars triggers an automatic Railway redeploy **from GitHub `main`**, so never change prod env vars while `main` carries unpromoted relay code. Verify with `/health/deep` (`checks.subgraph.upstream == "gateway"`). NOTE: `railway variables --set` may time out on the response yet still apply; re-read with `railway variables -s <svc> --json` before retrying. Deploy the prod subgraph from `subgraph/subgraph-gnosis-mainnet.yaml` (the default `subgraph.yaml` mirrors the production manifest: DataEdge V2 only, Gnosis).

6. **After every release event, update the release pipeline tracker (MANDATORY).** The single source of truth for "what's live / next RC / what's been QA'd" is **`totalreclaw-internal/docs/release-pipeline.md`**. The session that runs the event updates it **the same session** — never defer to a follow-up:
   - **RC publish** (workflow success) → update Latest RC + Status + history.
   - **Stable promote** (you dispatched `release-type=stable`) → swap the new version into Production, set Status `promoted`, append history.
   - **Prod infra change** (subgraph redeploy, relay endpoint repoint, chain flip) → note it under the affected integration.
   - **QA verdict** (GO / NO-GO) → update Status + blocker.

   This rule is canonical in `totalreclaw-internal/CLAUDE.md` (§"Release pipeline tracker") but is repeated HERE because release events are dispatched from THIS (public) repo — an agent operating only in the public repo otherwise never loads the rule and the tracker silently rots. (Added 2026-06-06 after a 2.4.4 stable promote shipped without a tracker update; the tracker had gone a month stale.)

For deployment procedures, follow the canonical runbook **[`docs/guides/deployment.md`](docs/guides/deployment.md)** (version-controlled source of truth — verified service↔env↔domain map, TS-relay `/health` contract, deploy-SHA sentinel, SHA hard-gate, subgraph + rollback). The machine-local `deploy-totalreclaw` skill mirrors it; if they disagree, the doc wins.

### Relay Environments

| Environment | Railway Service | URL | Deploys |
|-------------|----------------|-----|---------|
| **Staging** | `totalreclaw` | `https://api-staging.totalreclaw.xyz` | Auto on push to `main` |
| **Production** | `totalreclaw-production` | `https://api.totalreclaw.xyz` | Manual via `railway up -s totalreclaw-production -d` |

**IMPORTANT: All tests (E2E, integration, smoke, cross-client) MUST hit the staging relay (`api-staging.totalreclaw.xyz`), NEVER production.** Staging runs single-chain Gnosis (chain 100) for both tiers — same routing as production post-ops-1 (#283, closed 2026-06-05). Staging is on-chain **isolated**: it writes to its own DataEdge, V2 since 2026-12-03 (`0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6`; V1 `0xE7a4D2677B686e13775Ba9092631089e35F0BB91` retired) + dedicated `total-reclaw-gnosis-staging` subgraph, so staging E2E txs never touch production data. Test registrations send `X-TotalReclaw-Test: true` header and show as `[TEST]` in Telegram notifications.

**⚠️ SHARED DATABASE SERVER, SEPARATE SCHEMAS: staging + production relay share ONE Postgres instance (deliberate for now — Pedro, 2026-07-29), isolated by schema** — prod runs with `DATABASE_SCHEMA=production` (its tables live in `production.*`), staging uses the default `public` schema (verified 2026-09-24/26). So the *tables* are not shared, but the server, credentials and backups are. Consequences: (a) migrations run at boot per service against their own schema, and every migration must stay idempotent and schema-aware (catalog checks must filter on `table_schema`; an unfiltered `information_schema` check once skipped a prod column because staging had it); (b) any ad-hoc SQL must name the schema explicitly (`production.subscriptions` vs `public.subscriptions`), or you will read or write the wrong environment; (c) prod's `tiers` is Stripe-synced, but staging tier-sync is guarded to a no-op, so staging's `public.tiers` is maintained by hand. Since relay#80 (2026-11-22) it sets staging's write caps, so re-sync it after any Stripe quota or price change; (d) prod's connection `search_path` is `production, public`, so a table missing from `production` silently resolves to staging's `public` copy. Ad-hoc SQL procedure (credential injected by `railway run -s Postgres`, dry run, guarded transaction): `totalreclaw-internal/docs/specs/ops/shared-database-decision.md` §"Running ad-hoc SQL". **Re-evaluate (split the DB) before full product launch.** Full rationale, guardrails, and split plan: `totalreclaw-internal/docs/specs/ops/shared-database-decision.md`.

### Relay Quick Reference

```bash
# Staging deploys automatically on push to main
# Run smoke tests after staging deploys:
RELAY_URL=https://api-staging.totalreclaw.xyz npx tsx tests/e2e-relay/smoke-test.ts

# Promote to production (after smoke tests pass):
cd ../totalreclaw-relay && railway up -s totalreclaw-production -d

# Rollback production:
git checkout <known-good-commit>
railway up -s totalreclaw-production -d
git checkout main
```

### npm Publish Flow

```bash
# 1. Tests pass: cd client && npm test
# 2. E2E against staging: RELAY_URL=https://api-staging.totalreclaw.xyz npx tsx tests/e2e-relay/smoke-test.ts
# 3. Bump the version in a PR, merge it, then publish through CI (never `npm publish` by hand):
#    gh workflow run npm-publish.yml -f package=client -f release-type=rc -f rc-number=<n>
# 4. Verify: ./tests/verify-publish.sh
```

### Vault SPA (`app/`)

End-user web UI for the managed-mode vault. Recovery-phrase → derive EOA + Smart Account address → read encrypted facts from the subgraph through the relay → decrypt client-side. Phase 1 (reads) shipped 2026-05-17 in [#236](https://github.com/graphprotocol/totalreclaw/pull/236); writes (delete/pin/retype via ERC-4337 UserOps) are stubbed pending Phase 2.

- **Stack**: Vite + React 18 + TS strict, `@tanstack/react-query`, `@noble/curves`/`@noble/hashes`/`@scure/bip32`/`@scure/bip39` for crypto (no viem in bundle).
- **Relay endpoints used**: `GET /v1/smart-account?eoa=&chain=` (deterministic Smart Account derivation via `SimpleAccountFactory.getAddress`), `POST /v1/register` (idempotent), `GET /v1/billing/status?wallet_address=`, `POST /v1/subgraph` (GraphQL — `facts(where: { owner, isActive: true })` paginated).
- **Hosting**: Cloudflare Pages project `totalreclaw-app`. `main` → prod alias (`app.totalreclaw.xyz` once attached); branches → `<branch>.totalreclaw-app.pages.dev`. CI in `.github/workflows/deploy-app.yml` (test-gated + path-scoped). Build env: `VITE_SERVER_URL=https://api-staging.totalreclaw.xyz` for previews, `https://api.totalreclaw.xyz` for prod.
- **Relay CORS**: `CORS_ORIGINS` env var supports leftmost-subdomain wildcards. Current set covers `https://totalreclaw.xyz`, `https://app.totalreclaw.xyz`, `https://totalreclaw-app.pages.dev`, `https://*.totalreclaw-app.pages.dev`; staging also allows `http://localhost:5173` and `http://127.0.0.1:5173` for dev.

### QA Autopilot (vault SPA)

Autonomous regression harness for the vault SPA. Driver lives in `tools/qa-vault.mjs` (Playwright, reads phrase from macOS keychain locally or `QA_RECOVERY_PHRASE` env in CI, redacts any phrase fragment from console/network output, exits non-zero on regression).

- **Trigger 1 — preview deploy**: public-repo `deploy-app.yml` fires `gh workflow run qa-autopilot.yml` against `graphprotocol/totalreclaw-internal` after every Pages preview, passing the preview URL + PR number. Gated by the `INTERNAL_DISPATCH_PAT` secret.
- **Trigger 2 — daily cron**: 07:30 UTC against production (`https://app.totalreclaw.xyz`).
- **Trigger 3 — manual**: `gh workflow run qa-autopilot.yml -R graphprotocol/totalreclaw-internal -f target_url=<url>`.
- **On regression**: internal workflow opens an issue on the public repo tagged `qa-autopilot` with the run URL, redacted summary, and a 14-day artifact retaining the full JSON report + screenshot. Phrase + screenshots stay on the private side; only sanitized summary leaks across the wall.
- **Required secrets**: `QA_RECOVERY_PHRASE` + `PUBLIC_ISSUE_PAT` on `totalreclaw-internal`; `INTERNAL_DISPATCH_PAT` on `totalreclaw`. All three are fine-grained PATs scoped to a single repo with minimum permission (`issues:write` and `actions:write` respectively).
- **Docs**: see `docs/guides/qa-autopilot.md`.

---

## Current Status

- **Version**: [v1.0.0](https://github.com/graphprotocol/totalreclaw/releases/tag/release-v1.0.0) (tagged 2026-04-18) is the last GitHub release-tag milestone (Memory Taxonomy v1 + Retrieval v2 Tier 1). The `v1.0.0` tag is a milestone, not a per-package version — each package's current version advances per-release via CI (see "Packages published" below).
- **Phase**: Private Beta; v1 is the default extraction + write path across every client with zero env-var toggles
- **Packages published (current stables)**: `@totalreclaw/totalreclaw` (OpenClaw plugin) **3.4.5** (npm only — ClawHub retired 2026-07-30; `rc` dist-tag carries the latest release candidate (`X.Y.Z-rc.N`); 3.4.5 = the #639 human-mode `tr remember`/`tr forget` crash patch, 2026-09-06), `@totalreclaw/mcp-server` **3.8.0** (npm, 2026-12-16), `@totalreclaw/core` **2.8.0** (npm only, 2026-12-03) / `totalreclaw-core` **2.7.0** (PyPI + crates.io, 2026-11-23); `totalreclaw` (Python) **2.6.0** (PyPI, 2026-11-23; requires `totalreclaw-core>=2.7.0`; 2.5.2 on 2026-09-26 = #662 read-denial surfacing, 2.5.1 on 2026-09-16 = #638 resilient sidecar + #637 SKILL.md), `@totalreclaw/skill-nanoclaw` **3.0.0** (npm), `@totalreclaw/client` **1.3.0** (npm), `totalreclaw-memory` **2.0.1** (crates.io).
- **Default mode**: Managed Service. **Chain routing is single-chain Gnosis (ops-1 shipped, `totalreclaw-internal#283` closed 2026-06-05):** both Free and Pro route to Gnosis mainnet (chain 100). The legacy Free → Base Sepolia (84532) routing is retired.
- **Chain ID**: client `TOTALRECLAW_CHAIN_ID` env var removed in v1 — the client auto-detects its chain from the relay billing response (the relay decides per tier). So the client is chain-agnostic; the relay's `PIMLICO_CHAIN_ID` / `PRO_PIMLICO_CHAIN_ID` env vars are the source of truth.
- **Embedding model**: onnx-community/harrier-oss-v1-270m-ONNX (640d, ~344MB, q4, pre-pooled). Only supported model in v1; `TOTALRECLAW_EMBEDDING_MODEL` env var removed.
- **Memory taxonomy**: v1 (6 types: claim / preference / directive / commitment / episode / summary + 3 axes: source / scope / volatility). See `docs/specs/totalreclaw/memory-taxonomy-v1.md`.
- **Outer protobuf**: v4 (inner blob now v1 JSON; subgraph schema unchanged). See `totalreclaw-internal/docs/plans/2026-04-18-protobuf-v4-design.md`.
- **Crypto core**: `@totalreclaw/core@2.0.0` (Rust WASM for npm, PyO3 for PyPI) — adds `MemoryClaimV1` types, `validateMemoryClaimV1`, `rerankWithConfig` (Tier 1 source-weighted reranker), `parseMemoryTypeV1` / `parseMemorySource`. 455 native + 498 WASM + 508 PyO3 tests pass. Legacy v0 `rerank()` preserved for back-compat. (Current: `totalreclaw-core` 2.7.0 on PyPI + crates.io; npm `@totalreclaw/core` 2.8.0, 2026-12-03.)
- **OpenClaw integration**: Plugin installs without force flags (`openclaw plugins install`), hot-reload setup via `TOTALRECLAW_HOT_RELOAD=true`, auto-recall on `before_agent_start`, auto-extraction on `agent_end`, LLM config sourced from OpenClaw providers, plaintext fallback prevention
- **Relay**: Billing, Pimlico sponsorship, Gnosis-mainnet routing, and query proxying extracted to private `totalreclaw-relay` TypeScript repo (graphprotocol/totalreclaw-relay). Public server retains only self-hosted functionality (storage, search, auth).
- **Server-side tuning**: Relay billing response carries `extraction_interval`, `max_facts_per_extraction`, `max_candidate_pool`, and (planned) `ephemeral_ttl_days`. Clients read these from the billing cache — no npm/PyPI publish required to retune.
- **Staging**: Gnosis mainnet (chain 100) — staging relay endpoint, Pimlico-sponsored gas
- **Production**: Gnosis mainnet (chain 100) — production relay endpoint, Pimlico-sponsored gas
- **All releases via CI**: GitHub Actions workflows for npm, PyPI, and crates.io. Never publish manually. **ClawHub was retired as a channel on 2026-07-30** (registry-side duplicate-slug defect, [openclaw/clawhub#3212](https://github.com/openclaw/clawhub/issues/3212)) — npm is the plugin's only channel.
- **Credential model**: recovery phrase (legacy, retained) or `derived-bundle-v1` (Hermes + MCP — Option E Phase 2, #581; both consume `@totalreclaw/core>=2.6.0`, published 2026-08-16). Bundles carry derived vault keys plus an unscoped owner signing key — they remove the portable root from agent hosts but do **not** improve memory confidentiality at a compromised host, and are not yet revocable. Shipping as of 2026-08-16: core 2.6.0 (npm/PyPI/crates) and `totalreclaw` 2.5.0 (PyPI, Hermes); the MCP adapter ships in the next mcp-server release.
