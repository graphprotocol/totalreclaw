# Feature Comparison -- TotalReclaw Integrations

TotalReclaw works across several AI agent platforms. Encryption, storage, search and the v1 memory taxonomy are the same everywhere. The differences are in automation (lifecycle hooks), which actions are available, and which storage modes each client supports.

Current stable versions (2026-12-27): OpenClaw plugin `@totalreclaw/totalreclaw` 3.5.0, MCP server `@totalreclaw/mcp-server` 3.9.0, Hermes `totalreclaw` 2.7.0 (PyPI), ZeroClaw `totalreclaw-memory` 2.0.1 (crates.io), core 2.9.0 (npm, PyPI, crates.io).

> **Using Claude Code?** The Claude Code integration is being revamped (hooks plus a skill, so recall and capture happen automatically). Until the new version ships, Claude Code uses the MCP server column below; follow [`claude-code-setup.md`](claude-code-setup.md), not the Claude Desktop guide.

---

## Platform Feature Matrix

"MCP" covers every MCP host: Claude Desktop, Codex, Claude Code, Cursor and Windsurf. IronClaw (paused) also runs through the MCP server, so it has the same features as the MCP column.

| Feature | OpenClaw | MCP hosts | Hermes (Python) | ZeroClaw (Rust) |
|---------|:-:|:-:|:-:|:-:|
| **Memory Taxonomy v1** | | | | |
| 6-type taxonomy (claim / preference / directive / commitment / episode / summary) | Yes | Yes | Yes | Yes |
| source / scope / volatility axes | Yes | Yes | Yes | Yes |
| reasoning field for decision-style claims | Yes | Yes | Yes | Yes |
| **Automatic Memory** | | | | |
| Auto-recall (every message) | Yes | -- | Yes | Yes |
| Auto-extract (every 3 turns) | Yes | -- | Yes | Yes |
| Extract before context compaction | Yes | -- | Yes (as memory provider) | -- |
| Extract on reset / session end | Yes (reset) | -- | Yes (session end) | -- |
| Session debrief (v1 `summary`) | Yes | Yes (tool) | Yes | Yes |
| Mirror the host's built-in memory | -- | -- | Yes (`USER.md` / `MEMORY.md`) | -- |
| **Actions** | | | | |
| Remember / Recall | Yes | Yes | Yes | Yes |
| Forget / Export | Yes (CLI) | Forget: Yes. Export: Yes | Yes | Yes |
| Status (billing and usage) | Yes (CLI) | Yes | Yes | Yes |
| Pin / Unpin | Yes | Managed service only | Yes | -- |
| Retype / Set scope | Yes | Managed service only | Yes | -- |
| Import from Mem0 / ChatGPT / Claude / Gemini | Yes (CLI) | Not yet | Yes | -- |
| Import a TotalReclaw export file (not released yet) | Yes (CLI) | Yes | Yes | -- |
| Upgrade to Pro | Yes (CLI) | Yes | Yes | Yes |
| Consolidate (bulk dedup) | -- | Not yet | -- | -- |
| **Dedup and safety** | | | | |
| Exact-match fingerprint | Yes | Yes (managed service) | Yes | Yes |
| Near-duplicate check (cosine) | Yes | Yes | Yes | Yes |
| LLM-guided updates and contradictions | Yes | -- | Yes | -- |
| Sensitive-data filter ([guide](sensitive-data-filter.md)) | Yes | Yes | Yes | -- |
| **Search** | | | | |
| BM25 + Cosine + RRF reranking | Yes | Yes | Yes | Yes |
| Source-weighted final score (Retrieval v2 Tier 1) | Yes | Yes | Yes | Yes |
| Pinned memories rank higher | -- | Yes (managed service) | Yes | -- |
| Broadened search fallback | Yes | Yes | Yes | Yes |
| Hot cache (skip remote on repeat) | Yes | -- | -- | Yes |
| **Storage** | | | | |
| Managed service | Yes | Yes | Yes | Yes |
| Self-hosted server ([guide](self-hosted-deployment.md)) | Not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)) | Not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)) | -- | -- |

"CLI" means the action is a terminal command (`node .../tr-cli.js <command>` or `openclaw totalreclaw <command>`), not an agent tool.

> **Search tags are not keyed yet.** The server can recover keywords from them. It cannot decrypt memory text. See [security](../SECURITY.md#what-the-search-tags-reveal).

> **Import is a Pro feature on the managed service.** Hermes and OpenClaw check your plan before an import starts; a dry run works on every plan. The MCP server cannot import in the released version.

## In the next release (not released yet)

Core 3.0.0, MCP server 3.11.0, OpenClaw plugin 3.6.0 and Hermes 2.8.0:

- **Keyed search tags.** Tags of new memories are made with a key that only you hold.
- **Memories saved before the update** are not visible to the apps after the service moves: not in a search and not in an export. Export them **before** the move and import the file afterwards: [Update to the launch release](update-to-launch-release.md).
- **Sign-in.** The app signs in with your account key. There is nothing to set up.
- **Import of export files.** OpenClaw, Hermes and MCP apps import TotalReclaw's own [export files](exporting-memories.md), on every plan within its monthly limit.
- **Update needed.** An app that is too old says so and saves nothing until you update it.

ZeroClaw and NanoClaw are not ported to keyed tags.

---

## Platform Notes

**OpenClaw** -- Fully automatic. Memory extraction and recall happen through lifecycle hooks with no user action. The agent has the native `memory_search` / `memory_get` / `memory_save` tools plus `memory_pin` / `memory_unpin` / `memory_retype` / `memory_set_scope`. Forget, export and status are terminal commands (`node .../tr-cli.js <command>` or `openclaw totalreclaw <command>`); import and upgrade run only as `openclaw totalreclaw import` / `openclaw totalreclaw upgrade`, because they need the running gateway.

**MCP hosts (Claude Desktop, Codex, Claude Code, Cursor, Windsurf)** -- Tools only. The host agent decides when to call the memory tools; there is no automatic extraction. Account setup happens in your browser through `totalreclaw_pair`: your agent gives you a link and a PIN, and your recovery phrase never goes through the chat. On the managed service (the default), import and consolidate are not available yet. Pin, unpin, retype and set scope work on the managed service only.

**Hermes (Python)** -- Automatic, through Hermes' pre/post LLM call and session hooks. Pairing makes TotalReclaw Hermes' memory provider, which adds extraction before context compaction and mirrors Hermes' built-in memory (`USER.md` / `MEMORY.md`) into the vault. Tools: remember / recall / forget / export / status / pair / pin / unpin / retype / set_scope / import_from / upgrade / debrief. Hermes works with the managed service only.

**IronClaw (NEAR AI)** -- First-class integration has been paused since 2026-04-18. IronClaw works through the generic MCP server only (no `ironclaw mcp add` CLI, no lifecycle hooks), and automatic extraction requires routines (cron). The TEE protects the runtime; TotalReclaw protects the data.

**ZeroClaw (Rust)** -- Native Rust implementation through the Memory trait. Automatic recall and extraction, hot cache, decay handling (7-day half-life) and conflict resolution. Pin / unpin / retype / set scope and import are not implemented yet, and it works with the managed service only.

**NanoClaw** -- Not supported. See [nanoclaw-getting-started.md](nanoclaw-getting-started.md).

---

## Setup Guides

- [OpenClaw](openclaw-setup.md)
- [Claude Desktop](claude-desktop-setup.md)
- [Codex](codex-setup.md)
- [Claude Code / Cursor / Windsurf](claude-code-setup.md) (the Claude Code integration is being revamped)
- [Hermes (Python)](hermes-setup.md)
- [IronClaw (NEAR AI)](ironclaw-setup.md) (paused)
- [ZeroClaw (Rust)](zeroclaw-setup.md)

Not sure which one? Start at [install.md](install.md).

---

## Storage Modes

Version 1 works with the managed service, on every client. Self-hosted mode is not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). The table describes how it is meant to work ([self-hosted-deployment.md](self-hosted-deployment.md)).

| | Managed Service | Self-Hosted (not available yet) |
|---|---|---|
| **Storage** | On-chain (Gnosis Chain) via The Graph | Your PostgreSQL database |
| **Free tier** | 250 memories/month on Gnosis mainnet, permanent | Subject to your infrastructure |
| **Pro tier** | a higher write limit (3,000 memories/month on Gnosis mainnet, permanent), import, and a custom extraction interval (see `totalreclaw_status` for current pricing) | N/A |
| **Setup** | Pair in your browser through your client's setup guide | Run `server/` and point the client at it |
| **Export / import (MCP server)** | [Export](exporting-memories.md): yes. Import: not yet, use Hermes or OpenClaw | Planned |
| **Consolidation tool** | Not available (no batch delete on-chain) | Planned |
