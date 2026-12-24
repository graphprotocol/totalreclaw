<p align="center">
  <img src="docs/assets/logo.png" alt="TotalReclaw" width="120" />
</p>

<h1 align="center">TotalReclaw</h1>

<p align="center">
  <strong>End-to-end encrypted memory + knowledge graph for AI agents — portable, yours forever</strong>
</p>

<p align="center">
  <a href="https://totalreclaw.xyz">Website</a> ·
  <a href="https://www.npmjs.com/package/@totalreclaw/totalreclaw">npm (plugin)</a> ·
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server">npm (MCP)</a> ·
  <a href="https://pypi.org/project/totalreclaw/">PyPI</a> ·
  <a href="docs/guides/client-setup-v1.md">Getting Started</a> ·
  <a href="docs/architecture.md">Architecture</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server"><img src="https://img.shields.io/npm/v/@totalreclaw/mcp-server?label=MCP%20Server&color=7B5CFF" alt="npm MCP Server" /></a>
  <a href="https://www.npmjs.com/package/@totalreclaw/totalreclaw"><img src="https://img.shields.io/npm/v/@totalreclaw/totalreclaw?label=OpenClaw%20Plugin&color=7B5CFF" alt="npm Plugin" /></a>
  <a href="https://pypi.org/project/totalreclaw/"><img src="https://img.shields.io/pypi/v/totalreclaw?label=Python&color=7B5CFF" alt="PyPI" /></a>
  <a href="https://crates.io/crates/totalreclaw-memory"><img src="https://img.shields.io/crates/v/totalreclaw-memory?label=Rust&color=7B5CFF" alt="crates.io" /></a>
  <a href="https://github.com/graphprotocol/totalreclaw/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/graphprotocol/totalreclaw/ci.yml?branch=main&label=CI" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT%20(server%3A%20AGPL--3.0)-7B5CFF" alt="License" /></a>
</p>

<p align="center"><strong>Status:</strong> private beta — free tier open, no credit card, no waitlist.</p>

---

Your AI remembers everything — without remembering it for Big Tech. And starting with v1, every memory is structured: 6 speech-act types, provenance, scope, and volatility on every entry.

- **Private** — XChaCha20-Poly1305 encryption happens on-device. Your memory text is encrypted before it reaches the server, and the server does not hold the key to decrypt it. Search tags are a limit: see [what the server can learn](docs/SECURITY.md#what-the-search-tags-reveal).
- **Structured** — every memory typed by speech act with source, scope, and volatility. [Learn more →](docs/guides/memory-types-guide.md)
- **Portable** — one 12-word recovery phrase works across every supported agent. Switch platforms without losing a single memory. [Compare integrations →](docs/guides/feature-comparison.md)
- **Yours forever** — memories are anchored to Gnosis Chain and indexed by The Graph. No vendor lock-in, no data hostage.

Most AI memory products store your data unencrypted server-side, or leave encryption up to your deployment. TotalReclaw can't read your memories by design — that's the difference between a privacy promise and a structural guarantee.[^tags]

[^tags]: This is about memory text. The search tags are not keyed yet, so many of the words in your memories and searches can be recovered from them. Keyed tags will replace them. [Details](docs/SECURITY.md#what-the-search-tags-reveal).

| | TotalReclaw | Typical hosted memory |
|---|---|---|
| Server can decrypt your memory text? | No — E2E encrypted on-device | Yes |
| One-click plain-text export? | Yes | Varies |
| Works across agents? | Yes — OpenClaw, Claude Desktop, Hermes, ZeroClaw, any MCP host | Usually SDK-locked |
| Storage you control? | Yes — public chain (your own PostgreSQL does not work at present) | Vendor database |

> **New in v1 (April 2026):** memory taxonomy (6 types), source-weighted reranking, 4 new MCP tools (`totalreclaw_pin` / `totalreclaw_unpin` / `totalreclaw_retype` / `totalreclaw_set_scope`), protobuf v4 wire format. v1 is the default on every client. Existing vaults decrypt transparently. See the [v1 migration guide](docs/guides/v1-migration.md).

## Quick Start

One command per client. v1 is the default — no env toggles, no feature flags.

> Prefer the chat-driven install? Paste one host-agnostic line into any agent (OpenClaw, Hermes, Claude Desktop / Cursor / Windsurf): `Install TotalReclaw. See https://totalreclaw.xyz/install` — a short alias for the universal dispatcher ([`install.md`](docs/guides/install.md)).

| Client | Install |
|---|---|
| **OpenClaw** | `openclaw plugins install npm:@totalreclaw/totalreclaw` then `openclaw plugins enable totalreclaw` |
| **Claude Desktop** (and other MCP chat apps) | Install the TotalReclaw extension (or add `npx -y @totalreclaw/mcp-server` to the app's MCP config), then ask *"Set up TotalReclaw"* — see the [Claude Desktop guide](docs/guides/claude-desktop-setup.md) |
| **Claude Code / Cursor / Windsurf** | `claude mcp add -s user totalreclaw -- npx -y @totalreclaw/mcp-server` (or the JSON config), then ask *"Set up TotalReclaw"* — see the [coding-tools guide](docs/guides/claude-code-setup.md) |
| **Codex** (CLI, IDE extension, ChatGPT desktop app) | `codex plugin marketplace add graphprotocol/totalreclaw` then `codex plugin add totalreclaw@totalreclaw`, restart, then ask *"Set up TotalReclaw"* — see the [Codex guide](docs/guides/codex-setup.md) |
| **Python / Hermes** | `pip install totalreclaw` |
| **Rust / ZeroClaw** | `cargo add totalreclaw-memory` |
| **IronClaw** | via the generic MCP server (first-class integration paused) — see [IronClaw setup](docs/guides/ironclaw-setup.md) |

NanoClaw is not supported.

Then ask your agent to *"Set up TotalReclaw"*. You create or enter your recovery phrase in your browser, never in a chat. ZeroClaw and the Python library take it from your own code or environment. In your own code, start from the [Python library quick start](python/README.md#quick-start) (install, create the client, remember, recall) or the [Rust crate quick start](rust/totalreclaw-memory/README.md#quick-start).

## How It Works

1. **Your agent extracts facts** from conversations — typed by speech act (claim, preference, directive, commitment, episode, summary) and tagged with source, scope, volatility.
2. **Everything is encrypted on-device** — keys derived from your recovery phrase on your device. The server never receives your phrase or your encryption key.
3. **Encrypted data is stored on-chain** — memory text is stored as ciphertext, next to hashed search tags.
4. **Search works over encrypted data** — search tags and LSH let the server find relevant memories without decrypting them. The tags are being moved to keyed tags; until then many words can be recovered from them.
5. **Results are decrypted and ranked locally** — BM25 + cosine + RRF with source-weighted reranking (v1 Tier 1).

<p align="center"><img src="docs/assets/architecture.svg" width="720" alt="TotalReclaw architecture: encrypt on-device, store ciphertext on-chain, hashed-tag search, decrypt and rerank locally"/></p>

> Full technical deep dives: [Architecture](docs/architecture.md), [Memory Taxonomy v1](docs/specs/totalreclaw/memory-taxonomy-v1.md), [Tiered Retrieval](docs/specs/totalreclaw/tiered-retrieval.md).

## What's new in v1

v1 shipped across every client in April 2026. Highlights:

- **6-type speech-act taxonomy** — `claim / preference / directive / commitment / episode / summary`. Replaces the ambiguous 8-type v0 list.
- **3 orthogonal axes** — `source` (user / user-inferred / assistant / external / derived), `scope` (work / personal / health / family / creative / finance / misc / unspecified), `volatility` (stable / updatable / ephemeral).
- **Source-weighted reranking** — user-authored claims consistently rank above assistant-regurgitated noise. Structurally fixes the [97.8% junk problem](https://github.com/mem0ai/mem0/issues/4573) documented in other memory systems.
- **4 new MCP tools** — `totalreclaw_pin`, `totalreclaw_unpin`, `totalreclaw_retype`, `totalreclaw_set_scope`. Invoked by natural language ("pin that", "file that under work").
- **Protobuf v4 wire format** — outer wrapper bump; subgraph schema unchanged.
- **Env var cleanup** — several experimental env vars removed; a small set of user-facing env vars remain. See the [env vars reference](docs/guides/env-vars-reference.md).

Full details: [v1 migration guide](docs/guides/v1-migration.md) and [memory types guide](docs/guides/memory-types-guide.md).

## Import from Other AI Tools

Already using another AI assistant with memory? Tell your agent:

- *"Import my ChatGPT memories into TotalReclaw"*
- *"Import my Claude memories into TotalReclaw"*
- *"Import my Gemini history into TotalReclaw"*

Supported sources: **ChatGPT** (memories or conversations.json), **Claude** (memory export), **Gemini** (Google Takeout), **Mem0** (API or file), **MCP Memory Server** (JSONL). All imports are encrypted client-side before storage. See the [import guide](docs/guides/importing-memories.md).

On the managed service, import is a Pro feature, and every imported memory counts toward your monthly allowance. Import runs in OpenClaw and Hermes, not in the MCP server yet. See [pricing](https://totalreclaw.xyz/pricing) and the [feature comparison](docs/guides/feature-comparison.md).

## Your vault in the browser

View and curate your memories at [app.totalreclaw.xyz](https://app.totalreclaw.xyz) — no install required. Your recovery phrase is entered locally and never leaves your device; decryption happens entirely in the browser, so the server cannot decrypt your memories ([search tags are a limit](docs/SECURITY.md#what-the-search-tags-reveal)).

## Packages

| Package | Description | Install |
| --- | --- | --- |
| [@totalreclaw/totalreclaw](https://www.npmjs.com/package/@totalreclaw/totalreclaw) | OpenClaw plugin — automatic encrypted memory | `openclaw plugins install npm:@totalreclaw/totalreclaw` then `openclaw plugins enable totalreclaw` |
| [@totalreclaw/mcp-server](https://www.npmjs.com/package/@totalreclaw/mcp-server) | MCP server for Claude Desktop and other MCP clients | Add it to your app's MCP config: see the [setup guides](docs/guides/client-setup-v1.md) |
| [@totalreclaw/client](https://www.npmjs.com/package/@totalreclaw/client) | Client library (encryption, indexing, search, re-ranking) | `npm install @totalreclaw/client` |
| [totalreclaw](https://pypi.org/project/totalreclaw/) | Python client + Hermes Agent plugin | `pip install totalreclaw` |

## Pricing

**Free**: 250 memories/month, permanently stored on Gnosis mainnet, end-to-end encrypted — no credit card required. **Pro**: a higher write limit (3,000 memories/month), import, and a custom extraction interval. [See pricing →](https://totalreclaw.xyz/pricing)

## Self-Hosting

Self-hosted mode does not work at present: `@totalreclaw/client`, used by the MCP server, and `server/` do not speak the same protocol, so nothing can be stored, recalled, forgotten, exported or imported ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).

Once it works, you run the open-source server with PostgreSQL, with no dependency on totalreclaw.xyz:

```bash
cd server && cp .env.example .env && docker-compose up -d
```

Set `TOTALRECLAW_SELF_HOSTED=true`, `TOTALRECLAW_SERVER_URL=http://localhost:8080` and `TOTALRECLAW_RECOVERY_PHRASE` on the client (without the phrase the keys come from a fixed default password, [#943](https://github.com/graphprotocol/totalreclaw/issues/943)). Both modes encrypt identically — the difference is where the encrypted blobs are stored.

## Repository Structure

```
totalreclaw/
├── client/          TypeScript client library (encryption, indexing, search, re-ranking)
├── rust/            Rust core (XChaCha20-Poly1305, LSH, reranker) — compiles to WASM + PyO3
├── python/          Python client library + Hermes Agent plugin
├── skill/           OpenClaw plugin (automatic memory via lifecycle hooks)
├── skill-nanoclaw/  NanoClaw skill package (not supported; kept for reference)
├── mcp/             MCP server for Claude Desktop and other MCP clients
├── app/             Vault SPA (Vite + React) — managed-mode read UI
├── server/          Self-hosted server (FastAPI + PostgreSQL)
├── contracts/       Smart contracts (Gnosis Chain)
├── subgraph/        The Graph subgraph (AssemblyScript indexer)
├── docs/            Architecture, specs, and guides
└── tests/           Integration, parity, and E2E tests
```

## Documentation

### Start here

- [Universal install prompt](docs/guides/install.md) — one host-agnostic paste line; routes any agent to its runtime's setup guide.
- [Client setup](docs/guides/client-setup-v1.md) — one guide per app.
- [Memory types guide](docs/guides/memory-types-guide.md) — what gets stored and how to override it via natural language.
- [v1 migration guide](docs/guides/v1-migration.md) — if you're upgrading from v0.
- [Environment variables](docs/guides/env-vars-reference.md) — the user-facing env vars that matter.
- [Feature comparison](docs/guides/feature-comparison.md) — which features work on which client.

### Per-client setup

- [OpenClaw](docs/guides/openclaw-setup.md)
- [Claude Desktop](docs/guides/claude-desktop-setup.md)
- [Claude Code / Cursor / Windsurf](docs/guides/claude-code-setup.md)
- [Codex (CLI, IDE extension, ChatGPT desktop app)](docs/guides/codex-setup.md)
- [Hermes (Python)](docs/guides/hermes-setup.md)
- [IronClaw (NEAR AI)](docs/guides/ironclaw-setup.md) (first-class integration paused — works via the generic MCP server)
- [ZeroClaw (Rust)](docs/guides/zeroclaw-setup.md)

### Specs + architecture

- [Architecture](docs/architecture.md) — encryption, LSH, search, deduplication, network layer.
- [Memory Taxonomy v1](docs/specs/totalreclaw/memory-taxonomy-v1.md) — normative cross-client spec.
- [Retrieval v2](docs/specs/totalreclaw/retrieval-v2.md) — source-weighted reranking + future tiers.
- [Tiered Retrieval](docs/specs/totalreclaw/tiered-retrieval.md) — implementation-focused retrieval deep dive.
- [Client Consistency](docs/specs/totalreclaw/client-consistency.md) — cross-client contracts.

### Other

- [Importing memories](docs/guides/importing-memories.md) — ChatGPT, Claude, Gemini, Mem0.
- [totalreclaw.xyz](https://totalreclaw.xyz) — project homepage.

## License

- **Self-hosted server** (`server/`) — [AGPL-3.0](server/LICENSE)
- **All other code** — [MIT](LICENSE)
