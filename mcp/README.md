<p align="center">
  <img src="../docs/assets/logo.png" alt="TotalReclaw" width="80" />
</p>

<h1 align="center">@totalreclaw/mcp-server</h1>

<p align="center">
  <strong>Encrypted memory for Claude Desktop, Cursor, Windsurf, IronClaw, and any MCP-compatible agent</strong>
</p>

<p align="center">
  <a href="https://totalreclaw.xyz">Website</a> &middot;
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server">npm</a> &middot;
  <a href="../docs/guides/beta-tester-guide.md">Getting Started</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server"><img src="https://img.shields.io/npm/v/@totalreclaw/mcp-server?color=7B5CFF" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server"><img src="https://img.shields.io/npm/dm/@totalreclaw/mcp-server" alt="npm downloads"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License"></a>
</p>

---

End-to-end encrypted memory vault as an MCP server. Your memories are encrypted on your device before leaving -- no one can read them, not even us.

**v3.0.0 ships Memory Taxonomy v1** — 6 speech-act types + source / scope / volatility axes on every memory. Four new tools (`totalreclaw_pin`, `totalreclaw_unpin`, `totalreclaw_retype`, `totalreclaw_set_scope`) let agents override categorization via natural language. Source-weighted reranking ranks user-authored claims above assistant-regurgitated noise. See [memory types guide](../docs/guides/memory-types-guide.md).

**Requirements:** Node.js 20+. Intel Macs (darwin-x64) are not supported: the embedding runtime (`onnxruntime-node`) ships no binary for them, so the server exits at startup with a message saying so. Use Apple silicon, Linux or Windows. On Apple silicon, use an arm64 build of Node.js (an x64 Node under Rosetta also fails).

## Quick Start

### 1. Add to your MCP client

#### Claude Desktop

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "totalreclaw": {
      "command": "npx",
      "args": ["-y", "@totalreclaw/mcp-server"]
    }
  }
}
```

> **Note:** The server URL defaults to `https://api.totalreclaw.xyz` (the managed service). You only need to set `TOTALRECLAW_SERVER_URL` if you are running a self-hosted server.

#### Cursor / Windsurf

Add to your MCP settings (Settings > MCP Servers):

```json
{
  "totalreclaw": {
    "command": "npx",
    "args": ["-y", "@totalreclaw/mcp-server"]
  }
}
```

#### IronClaw (NEAR AI)

Add to your IronClaw MCP configuration (typically `~/.ironclaw/mcp.json` or via the IronClaw dashboard):

```json
{
  "mcpServers": {
    "totalreclaw": {
      "command": "npx",
      "args": ["@totalreclaw/mcp-server"]
    }
  }
}
```

See the [IronClaw setup guide](../docs/guides/ironclaw-setup.md) for the full walkthrough including background routines.

### 2. Set up your account in the browser

Restart your MCP client, then ask your agent: *"Set up TotalReclaw."* It calls `totalreclaw_pair` and gives you a link and a 6-digit PIN. Open the link in any browser, on this computer or your phone. The page creates your 12-word recovery phrase, or takes the one you already have. Your phrase never goes through the chat and is never written into your MCP config. The link works for about 10 minutes; if it stops working, ask your agent for a new one. When the page says "You're all set", TotalReclaw works in the same chat right away; no second restart. (If a memory tool still says it is not set up, fully quit and reopen your MCP client once.) Full walkthrough: [Claude Desktop setup guide](../docs/guides/claude-desktop-setup.md).

> **Save your recovery phrase somewhere safe.** It's the only way to recover your encrypted memories. To read it back later, run `npx @totalreclaw/mcp-server show-phrase` yourself: `show-phrase` and `setup` refuse to run through a pipe and in a shell that OpenClaw or a coding agent marks as its own (this is not a complete block, so never ask your agent to run them). On Windows use PowerShell or Windows Terminal for them, not Git Bash.

**Group chats.** Memory works in direct chats. Groups need to be allowed by the owner: the automatic capture saves nothing from a group until then. To see the groups and allow one, run `npx @totalreclaw/mcp-server groups` and then `groups allow <number>` in your own terminal. Changes are refused through a pipe and in a shell that OpenClaw or a coding agent marks as its own (this is not a complete block, so never ask your agent to run them). The command exits 1 when it did not do what was asked.

> **Note:** The first run downloads a ~600MB embedding model for local inference. This is cached locally and only happens once.

If another TotalReclaw client on this computer (OpenClaw, Hermes) already saved your account in `~/.totalreclaw/credentials.json`, the server uses it and you can skip this step. Pairing does not replace that file unless you ask to replace your account and confirm it on the pairing page (your old file is kept as a copy). The server can't yet read a phrase that Hermes keeps in the system keychain; in that case it tells you so and leaves the Hermes account untouched.

<details>
<summary>Legacy: manual setup (discouraged): terminal wizard or phrase in the config</summary>

`npx @totalreclaw/mcp-server setup` generates a phrase in your own terminal, shows it once, saves it to `~/.totalreclaw/credentials.json` and prints a config snippet (without the phrase). Run it yourself, never through your AI agent. Putting the phrase into the config as `TOTALRECLAW_RECOVERY_PHRASE` stores it in plain text in a config file: anything that can read that file gets full access to your memories, and the server does not convert it to derived keys. If your client supports a credential vault, store the variable there instead. See the [setup guide](../docs/guides/claude-desktop-setup.md#advanced-recovery-phrase-in-the-config-not-recommended).

</details>

### 3. Verify

Ask your agent: *"Do you have access to TotalReclaw memory tools?"*

## Protocol Support

The server speaks both MCP protocol eras over stdio, with no configuration: hosts that open with `initialize` (MCP 2025-11-25 and earlier — Claude Desktop, Cursor, Claude Code by default) and hosts that open with `server/discover` (MCP 2026-07-28 — e.g. Claude Code with `MCP_PROTOCOL_NEGOTIATION=auto`). Tools and behaviour are identical in both. Details: [MCP dual-era spec](../docs/specs/totalreclaw/mcp-dual-era.md).

## How It Works

All cryptographic operations (XChaCha20-Poly1305, HKDF key derivation, LSH hashing, blind indices, content fingerprinting) are powered by [`@totalreclaw/core`](https://www.npmjs.com/package/@totalreclaw/core) -- a unified Rust/WASM module shared across all TotalReclaw clients.

All encryption happens **client-side** inside the MCP server process on your machine:

1. Facts are encrypted with XChaCha20-Poly1305 before leaving your device
2. Search uses blind indices (SHA-256 hashes) -- the server never sees your queries
3. In managed mode your recovery phrase derives all keys (BIP-39 seed, then HKDF)
4. Encrypted facts are stored on-chain (Gnosis Chain) and indexed by The Graph

The server only ever sees ciphertext and hashed tokens.

## Automatic Capture of OpenClaw Chats

**Needs `.trajectory.jsonl` session files.** The automatic capture of this server reads only these files. OpenClaw 2026.7.1 writes them; OpenClaw 2026.9.2 and newer do not, and with those the server captures nothing by itself (`totalreclaw_remember` and `totalreclaw_recall` work as before). `totalreclaw_status` says so when no such file was written in the last 7 days. For automatic capture on a newer OpenClaw, use the [TotalReclaw OpenClaw plugin](https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md) in place of this server, not beside it. The plugin captures there only when OpenClaw allows it conversation access (`plugins.entries.totalreclaw.hooks.allowConversationAccess: true`).

In managed mode the server also reads the OpenClaw chat files on this computer (`~/.openclaw/agents/*/sessions/`) every minute and stores what it finds in them. This needs a model. The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `plugins.entries.totalreclaw.config.extraction.llm`. Both are read from `openclaw.json`. The provider's key is read from the provider config, the auth profiles or the environment; a server on your own network needs none. Without a model, or while `openclaw.json` cannot be read, the server does not read the chats and does not change the shared mark in `~/.totalreclaw/extract-state.json`, and `totalreclaw_status` says that the automatic capture is off. The main model is that of `agents.defaults.systemAgent.agentId`, else of the only agent, else of the agent with `default: true`, else of the first one (none with `agents.ownership: "explicit"`); an agent without its own model uses `agents.defaults.model`. An agent is read only when its model is of the same provider as the main model, unless `extraction.llm` names a provider or an address. The server does not follow `$include` in `openclaw.json`: with it, the chats are not read. A key added later to the auth profiles is found without a restart.

The mark moves only when the model has read the text:

- The provider refuses the call (HTTP 401, 402, 403 or 404, or an error code for no credit, a reached spend limit or an ended plan: key, credit or model name): nothing is marked, `totalreclaw_status` says why, and the server asks again after 30 minutes, or at once when the key or model changes. It then asks about the other chats first, so one refused chat does not keep the rest unread. A chat that gets HTTP 403 again after another chat was answered is taken as refused for its text: it is tried 5 times like any failed call, and the other chats go on.
- Another failed call, an empty or refused answer or an answer that cannot be read: the part is tried 5 times over about half an hour, then given up with one log line.
- An outage (rate limit, server error, time-out, no connection): the part is retried for 24 hours, at most every 30 minutes.

`totalreclaw_status` names the last failure.

A chat file that was never read and that nothing has been written to for 7 days is not read any more: once a model is there again, the mark moves to its end. So after a key problem of more than 7 days, such chats are not captured.

## Available Tools

All 18 tools are invoked by the host agent from natural language context. Tool schemas include v1 taxonomy fields (`type`, `source`, `scope`, `reasoning`).

| Tool | Description |
|------|-------------|
| `totalreclaw_remember` | Store a fact in encrypted memory. Supports v1 taxonomy (`type`, `scope`, `reasoning`) + legacy types for migration |
| `totalreclaw_recall` | Search memories by natural language query. Source-weighted ranking (Retrieval v2 Tier 1) |
| `totalreclaw_forget` | Delete a specific memory by ID |
| `totalreclaw_pin` | Pin a memory so auto-resolution never supersedes it. Accepts `fact_id` or `memory_id` |
| `totalreclaw_unpin` | Remove the pin, returning the memory to active status |
| `totalreclaw_retype` *(new in v3.0.0)* | Change the v1 type of a memory (e.g. `preference` → `directive`) via supersession |
| `totalreclaw_set_scope` *(new in v3.0.0)* | Change the v1 scope of a memory (e.g. set to `work` / `personal`) |
| `totalreclaw_export` | Export all memories decrypted as Markdown or JSON |
| `totalreclaw_status` | Check billing status and quota usage |
| `totalreclaw_import` | Re-import previously exported memories |
| `totalreclaw_import_from` | Import from Mem0, MCP Memory Server, ChatGPT, Claude, or generic JSON/CSV |
| `totalreclaw_import_batch` | Batch import with background polling |
| `totalreclaw_consolidate` | Merge duplicate and related memories |
| `totalreclaw_debrief` | End-of-conversation summary to capture broader context |
| `totalreclaw_upgrade` | Get a link to upgrade to Pro |
| `totalreclaw_account` | View account details (wallet, tier, quota, credential kind) |
| `totalreclaw_pair` | Set up the account via a browser pair flow — the browser generates/imports a recovery phrase out-of-band (never through chat) |
| `totalreclaw_support` | Troubleshooting help + contact links |

> **Onboarding (recovery phrase):** the `totalreclaw_setup` tool was removed in 3.2.1 for phrase-safety. The preferred path is the server's own `totalreclaw_pair` browser flow (URL + PIN; the phrase is generated or imported in the browser and never enters chat). Alternatively, follow the URL-driven flow at [`docs/guides/claude-code-setup.md`](../docs/guides/claude-code-setup.md): source the phrase out-of-band (OpenClaw / Hermes browser pair flow, offline BIP-39 generator, or a prior `~/.totalreclaw/credentials.json` cache) and paste it into `TOTALRECLAW_RECOVERY_PHRASE` in the MCP host config. Either way, the agent never sees the phrase.

Users invoke the new v1 tools naturally: *"pin that"*, *"that was actually a rule, not a preference"*, *"file that under work"*. Tool descriptions teach the host LLM to match utterances to tools.

### Memory Taxonomy v1 (`@totalreclaw/core 2.0`)

MCP server v3.0.0 writes v1 inner blobs (outer protobuf wrapper `version = 4`).
The six v1 types correspond to Searle's speech-act classes:

- **claim** — assertive ("lives in Lisbon", "chose PostgreSQL"). Absorbs legacy fact/context/decision.
- **preference** — expressive ("likes dark mode").
- **directive** — imperative ("always check d.get(errors)"). Replaces legacy `rule`.
- **commitment** — commissive ("will ship v2 Friday"). Replaces legacy `goal`.
- **episode** — narrative ("deployed v1.0 on March 15"). Replaces legacy `episodic`.
- **summary** — derived synthesis (debrief pipelines only).

v0 types (`fact`, `context`, `decision`, `rule`, `goal`, `episodic`) are still
accepted by the `remember` tool and auto-mapped to v1 equivalents. Recall
output includes `source` and `scope` when available.

See [`docs/specs/totalreclaw/memory-taxonomy-v1.md`](../docs/specs/totalreclaw/memory-taxonomy-v1.md).

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `TOTALRECLAW_RECOVERY_PHRASE` | 12-word BIP-39 recovery phrase. Deprecated in favour of a `derived-bundle-v1` bundle in `credentials.json` — see "Credential Material" below | Required unless a `version: 2` bundle is present |
| `TOTALRECLAW_SERVER_URL` | TotalReclaw server URL (only needed for self-hosted) | `https://api.totalreclaw.xyz` |
| `TOTALRECLAW_SELF_HOSTED` | Use a self-hosted server instead of the managed service | `false` |
| `TOTALRECLAW_CREDENTIALS_PATH` | Override credentials file location | `~/.totalreclaw/credentials.json` |
| `TOTALRECLAW_CACHE_PATH` | Override encrypted cache file location | `~/.totalreclaw/cache.enc` |

> **v1 env cleanup:** `TOTALRECLAW_CHAIN_ID`, `TOTALRECLAW_EMBEDDING_MODEL`, `TOTALRECLAW_STORE_DEDUP`, `TOTALRECLAW_LLM_MODEL`, `TOTALRECLAW_SESSION_ID`, `TOTALRECLAW_TAXONOMY_VERSION`, `TOTALRECLAW_CLAIM_FORMAT`, and `TOTALRECLAW_DIGEST_MODE` were removed. All tiers use Gnosis mainnet; chain selection is no longer user-configurable. The MCP server silently ignores these vars for a transition period. See the [env vars reference](../docs/guides/env-vars-reference.md).

## Recovery phrase checks

A recovery phrase must be generated, never invented. In managed mode the server
checks the BIP-39 checksum:

| What the server finds | What happens |
|---|---|
| Wrong checksum | The server starts unconfigured and every tool call says why. Nothing is registered or written. |
| Extra spaces, tabs or line breaks between the words | Refused the same way. Keep an exact copy of the old text first, then write the words with single spaces, or pair again. |
| Other unusual characters that still work (for example a no-break space) | The vault opens as before. `totalreclaw_status` shows a warning. Keep the stored text as it is. |

A refused phrase from `credentials.json` can be replaced: ask your agent to pair
again (`totalreclaw_pair` with `replace=true`; the pairing page asks you to
confirm). A refused `TOTALRECLAW_RECOVERY_PHRASE` takes precedence over pairing,
so remove it from the MCP configuration and restart first.

`credentials.json` can be the only copy of your phrase. `setup` and pairing with
`replace=true` keep the old file as `credentials.json.replaced-<time>` (mode
0600) before writing over it, and write nothing if the copy fails. After `setup`
has written the new file and read it back, it removes the copy that this run
made, if the new file holds everything that the copy holds. All other copies
stay on disk, also older ones with the same phrase, and `setup` prints their
paths. A copy can hold a phrase in plain text: delete it only when you have that
phrase written down.

## Credential Material

The managed-service (subgraph) path configures from **either** a BIP-39 recovery
phrase (the legacy path, above) **or** a `derived-bundle-v1` credential bundle
(Option E Phase 2 — [#581](https://github.com/graphprotocol/totalreclaw/issues/581)):
the four HKDF-derived vault keys plus a signing key, but never the phrase or
the 64-byte BIP-39 seed. See
[`docs/specs/totalreclaw/client-consistency.md`](../docs/specs/totalreclaw/client-consistency.md#credential-material)
for the full cross-client contract.

**Precedence** (first match wins):

1. `TOTALRECLAW_RECOVERY_PHRASE` env var — a phrase. Deprecated but retained.
2. `~/.totalreclaw/credentials.json` with `"version": 2` — a `derived-bundle-v1`
   bundle.
3. `~/.totalreclaw/credentials.json` legacy shape — `{"mnemonic": "…", ...}`.

A `credentials.json` with a `version` field present and **not** `2` is a loud,
fatal startup error — never a silent downgrade to legacy handling. Same for a
`version: 2` file that fails schema validation (malformed hex, an
`owner-eoa` bundle carrying a `grant`, a `signing.address` that doesn't match
the address of `signing.private_key`, …).

**MCP-specific gaps vs. the Hermes (Python) implementation** — tracked
explicitly, not silently unsupported:

- **No OS-keychain unwrap.** MCP only reads the plaintext ("headless / no
  keychain") bundle storage form. A `version: 2` file with
  `"keychain_wrapped": true` (the desktop-keychain storage form Hermes
  writes), or Hermes' older `__keychain__:v1:` marker file, is not read. The
  server starts unconfigured and every tool call returns `not_configured`
  with `reason: "keychain_wrapped"` and an explanation (before 3.5.1 the
  server exited at startup, so the host showed no tools). `totalreclaw_pair`
  refuses to overwrite the file. The same applies to an unknown `version`
  (`reason: "unknown_version"`). A `version: 2` bundle that fails validation
  is still fatal at startup.
- **No `TOTALRECLAW_CREDENTIALS_PROVIDER` / external-secret-manager
  transport.** MCP always reads `credentials.json` from disk (or
  `TOTALRECLAW_CREDENTIALS_PATH`) — it has no `file` / `external` provider
  abstraction yet.
- **No local-migration tool.** MCP does not write a `version: 2` bundle from
  an existing plaintext mnemonic on its own initiative — that credential is
  produced by Hermes's `auto_migrate.py` or the vault SPA's pair-time
  provisioning, and simply *read* by the MCP server if present.
- **Bundle-mode pairing (`totalreclaw_pair`) is wired but currently inert.**
  The relay does not yet forward a `payload_type` field on the pair
  envelope, so `totalreclaw_pair` always completes via the legacy-phrase
  path today. The `derived-bundle-v1` completion branch is implemented and
  fixture-tested (`tests/pair-bundle.test.ts`) so it activates automatically
  once the relay-side plumbing (tracked separately) lands.

**Self-hosted mode is unaffected and unrelated.** It is a completely
separate credential system (`MASTER_PASSWORD` + a random, server-issued
salt — no BIP-39 root at all) and never consults bundle detection.

**Dependency note:** bundle support requires an `@totalreclaw/core` release
exposing `parseBundleV1` / `validateBundleV1` / `deriveBundleFromMnemonic`.
That gate is **cleared** — `@totalreclaw/core` **2.6.0** (published
2026-08-16) carries all three in both the `nodejs` and `./web` builds, and
`package.json` requires `^2.6.0`. (The earlier `2.6.0-rc.1` predated #587 and
did **not** carry them; it is superseded by 2.6.0.) The runtime
feature-detection in `src/subgraph/bundle.ts` is retained deliberately — it
keeps a stale-install downgrade loud rather than a crash.

## Free Tier & Pricing

- **Free tier** — 250 memories/month on Gnosis mainnet. Permanent storage. Cosine dedup (paraphrase detection). E2E encrypted. No credit card required.
- **Pro tier** — 3,000 memories/month on Gnosis mainnet. Permanent. LLM-guided dedup (catches contradictions). Custom extraction interval. Pay via the `totalreclaw_upgrade` tool or visit <https://totalreclaw.xyz/pricing>.

Pay with card via Stripe. Use `totalreclaw_status` to check current pricing. Counter resets monthly.

## Development

```bash
npm run build    # Build
npm test         # Run tests
npm run lint     # Lint
```

## Learn More

- [Client setup guide (v1)](../docs/guides/client-setup-v1.md) — one install command per client
- [Memory types guide](../docs/guides/memory-types-guide.md) — what gets stored and natural-language overrides
- [v1 migration guide](../docs/guides/v1-migration.md) — upgrading from v0
- [Environment variables](../docs/guides/env-vars-reference.md) — the 5 env vars that matter
- [Feature comparison](../docs/guides/feature-comparison.md) — what works on each client
- [IronClaw setup guide](../docs/guides/ironclaw-setup.md) — full walkthrough for IronClaw (NEAR AI) agents
- [totalreclaw.xyz](https://totalreclaw.xyz)
- [Main repository](https://github.com/graphprotocol/totalreclaw)

## License

MIT
