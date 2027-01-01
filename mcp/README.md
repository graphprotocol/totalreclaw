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
  <a href="../docs/guides/install.md">Getting Started</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server"><img src="https://img.shields.io/npm/v/@totalreclaw/mcp-server?color=7B5CFF" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@totalreclaw/mcp-server"><img src="https://img.shields.io/npm/dm/@totalreclaw/mcp-server" alt="npm downloads"></a>
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License"></a>
</p>

---

End-to-end encrypted memory vault as an MCP server. Your memories are encrypted on your device before leaving -- we cannot decrypt them. Search tags are not keyed yet, so keywords can be recovered from them ([details](https://github.com/graphprotocol/totalreclaw/blob/main/docs/SECURITY.md#what-the-search-tags-reveal)). The embedding library's usage reports are switched off.

**Requirements:** Node.js 20+. Intel Macs (darwin-x64) are not supported: the embedding runtime (`onnxruntime-node`) ships no binary for them, so the server exits at startup with a message saying so. Use Apple silicon, Linux or Windows. On Apple silicon, use an arm64 build of Node.js (an x64 Node under Rosetta also fails).

## Quick Start

### 1. Add to your MCP client

#### Claude Desktop

Install the TotalReclaw extension: see the [Claude Desktop setup guide](../docs/guides/claude-desktop-setup.md). If you can't install extensions, add to `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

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

> **Note:** The server URL defaults to `https://api.totalreclaw.xyz` (the managed service). Leave `TOTALRECLAW_SERVER_URL` unset.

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
      "args": ["-y", "@totalreclaw/mcp-server"]
    }
  }
}
```

See the [IronClaw setup guide](../docs/guides/ironclaw-setup.md) for the full walkthrough including background routines.

**Before the first start**, download the package once, so that your client does not give up while `npx` is still downloading:

```bash
npm exec --yes --package=@totalreclaw/mcp-server -- node --version
```

On Linux, put `ONNXRUNTIME_NODE_INSTALL=skip ` in front of it to leave out GPU libraries that TotalReclaw does not use (about 260 MB). If your config names a version, such as `@totalreclaw/mcp-server@latest`, use the same name here: `npx` keeps a separate copy for each name. If the `totalreclaw_` tools are missing after the first start, run the command again and restart the client.

### 2. Set up your account in the browser

Restart your MCP client, then ask your agent: *"Set up TotalReclaw."* It calls `totalreclaw_pair` and gives you a link and a 6-digit PIN. Open the link in any browser, on this computer or your phone. The page creates your 12-word recovery phrase, or takes the one you already have. Your phrase never goes through the chat and is never written into your MCP config. The link works for about 10 minutes; if it stops working, ask your agent for a new one. When the page says "You're all set", TotalReclaw works in the same chat right away; no second restart. (If a memory tool still says it is not set up, fully quit and reopen your MCP client once.) Full walkthrough: [Claude Desktop setup guide](../docs/guides/claude-desktop-setup.md).

> **Save your recovery phrase somewhere safe.** It's the only way to recover your encrypted memories. To read it back later, run `npx @totalreclaw/mcp-server show-phrase` yourself: `show-phrase` and `setup` refuse to run through a pipe and in a shell that OpenClaw or a coding agent marks as its own (this is not a complete block, so never ask your agent to run them). On Windows use PowerShell or Windows Terminal for them, not Git Bash.

**Group chats.** Memory works in direct chats. Groups need to be allowed by the owner: the automatic capture saves nothing from a group until then. To see the groups and allow one, run `npx @totalreclaw/mcp-server groups` and then `groups allow <number>` in your own terminal. Changes are refused through a pipe and in a shell that OpenClaw or a coding agent marks as its own (this is not a complete block, so never ask your agent to run them). The command exits 1 when it did not do what was asked. If you use the plugin and the MCP server on one computer, update both. This setting is about the automatic capture; for the tools, see [Group chats and the MCP tools](#group-chats-and-the-mcp-tools).

> **Note:** The first run downloads an embedding model of about 230 MB. This happens once.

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
2. Search uses hashed tags (SHA-256). The server does not receive your query text, but the tags are not keyed yet, so it can recover keywords from them
3. Your recovery phrase derives the keys (BIP-39 and HKDF).
4. Encrypted facts are stored on-chain (Gnosis Chain) and indexed by The Graph

The server receives ciphertext and hashed search tags, and cannot decrypt your memories.

## Automatic Capture of OpenClaw Chats

**Needs `.trajectory.jsonl` session files.** The automatic capture of this server reads only these files. OpenClaw 2026.7.1 writes them; OpenClaw 2026.9.2 and newer do not, and with those the server captures nothing by itself (`totalreclaw_remember` and `totalreclaw_recall` work as before). `totalreclaw_status` says so when no such file was written in the last 7 days. For automatic capture on a newer OpenClaw, use the [TotalReclaw OpenClaw plugin](https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/openclaw-setup.md) in place of this server, not beside it. The plugin captures there only when OpenClaw allows it conversation access (`plugins.entries.totalreclaw.hooks.allowConversationAccess: true`).

In managed mode the server reads the OpenClaw chat files on this computer (`~/.openclaw/agents/*/sessions/`) every minute and stores what it finds in direct chats (see **Group chats** above). Only one server reads at a time. At a start, and after a time without a model or without pairing, a chat with no mark yet starts at its end: what was said before is not read. A chat file that nothing was written to for 7 days is not read.

This needs a model. The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `plugins.entries.totalreclaw.config.extraction.llm`. Both are read from `openclaw.json`. The provider's key is read from the provider config, the default agent's auth profiles or the environment; a server on your own network needs none. Without a model, or while `openclaw.json` cannot be read, the server does not read the chats and does not change the shared mark in `~/.totalreclaw/extract-state.json`, and `totalreclaw_status` says that the automatic capture is off. The main model is that of `agents.defaults.systemAgent.agentId`, else of the only agent, else of the agent with `default: true`, else of the first one (none with `agents.ownership: "explicit"`); an agent without its own model uses `agents.defaults.model`. An agent is read only when its model is of the same provider as the main model, unless `extraction.llm` names a provider or an address. The server does not follow `$include` in `openclaw.json`: with it, the chats are not read. A key added later to the auth profiles is found without a restart.

The mark moves only when the model has read the text:

- The provider refuses the call (HTTP 401, 402, 403 or 404, or an error code for no credit, a reached spend limit or an ended plan: key, credit or model name): nothing is marked, `totalreclaw_status` says why, and the server asks again after 30 minutes, or at once when the key or model changes. It then asks about the other chats first, so one refused chat does not keep the rest unread. A chat that gets HTTP 403 again after another chat was answered is taken as refused for its text: it is tried 5 times like any failed call, and the other chats go on.
- Another failed call, an empty or refused answer or an answer that cannot be read: the part is tried 5 times over about half an hour, then given up with one log line.
- An outage (rate limit, server error, time-out, no connection): the part is retried for 24 hours, at most every 30 minutes.

`totalreclaw_status` names the last failure.

### Group chats and the MCP tools

The TotalReclaw MCP server cannot tell which chat a tool call comes from:
OpenClaw sends it the tool's name and arguments, nothing about the chat. If
your agent is in a group, anyone there who can talk to it can have it search, add
or delete your memories, and what it finds is posted in the group. To stop this, give
groups their own agent and deny it the server's tools
(`"tools": { "deny": ["totalreclaw__*"] }`, with the name you gave the server in
`mcp.servers`), bound to `peer: { "kind": "group", "id": "*" }` on each
channel. A deny on `channels.<channel>.groups."*"` also works, but a group with
its own `tools` setting replaces it, so repeat the deny there. Neither setting
helps if the agent can run shell commands or read files in that group.

Example for `openclaw.json` (Telegram, with a server named `totalreclaw`):

```json
{
  "agents": { "list": [
    { "id": "main", "default": true },
    { "id": "groups", "workspace": "~/.openclaw/workspace-groups",
      "tools": { "deny": ["totalreclaw__*"] } }
  ] },
  "bindings": [
    { "agentId": "groups",
      "match": { "channel": "telegram", "peer": { "kind": "group", "id": "*" } } }
  ]
}
```

## Available Tools

The server offers 18 tools. Your agent picks them from what you say: *"pin that"*, *"that was a rule, not a preference"*, *"file that under work"*.

| Tool | Description |
|------|-------------|
| `totalreclaw_remember` | Store a fact in encrypted memory. Supports v1 taxonomy (`type`, `scope`, `reasoning`) + legacy types for migration |
| `totalreclaw_recall` | Search memories by natural language query. Source-weighted ranking (Retrieval v2 Tier 1) |
| `totalreclaw_forget` | Delete a specific memory by ID |
| `totalreclaw_pin` | Pin a memory so auto-resolution never supersedes it. Accepts `fact_id` or `memory_id` |
| `totalreclaw_unpin` | Remove the pin, returning the memory to active status |
| `totalreclaw_retype` | Change the v1 type of a memory (e.g. `preference` → `directive`) via supersession |
| `totalreclaw_set_scope` | Change the v1 scope of a memory (e.g. set to `work` / `personal`) |
| `totalreclaw_export` | Export all memories as JSON or Markdown, saved to a readable (not encrypted) file |
| `totalreclaw_status` | Check billing status and quota usage |
| `totalreclaw_import` | Import a TotalReclaw export file (preview first, every plan within its monthly limit) |
| `totalreclaw_import_from` | Import from Mem0, MCP Memory Server, ChatGPT, Claude, Gemini or JSON/CSV (not available yet) |
| `totalreclaw_import_batch` | Large imports in parts (not available yet) |
| `totalreclaw_consolidate` | Merge duplicates (not available yet) |
| `totalreclaw_debrief` | End-of-conversation summary to capture broader context |
| `totalreclaw_upgrade` | Get a link to upgrade to Pro |
| `totalreclaw_account` | View account details (wallet, tier, quota, credential kind) |
| `totalreclaw_pair` | Set up the account via a browser pair flow — the browser generates/imports a recovery phrase out-of-band (never through chat) |
| `totalreclaw_support` | Troubleshooting help + contact links |

Ask for an export to get all your memories as JSON or Markdown; each export is saved to a file in `~/.totalreclaw/exports/`, which is readable text and is never deleted for you ([guide](https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/exporting-memories.md)). An export file can be imported again with `totalreclaw_import`. Import from other tools: Hermes or the OpenClaw plugin (Pro).

Every memory has one of six types (claim, preference, directive, commitment, episode, summary), a source and a scope. Old type names are still accepted. See the [memory types guide](../docs/guides/memory-types-guide.md).

## Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `TOTALRECLAW_RECOVERY_PHRASE` | 12-word BIP-39 recovery phrase. Deprecated in favour of a `derived-bundle-v1` bundle in `credentials.json` — see "Credential Material" below | Not needed after pairing |
| `TOTALRECLAW_SERVER_URL` | Relay URL (leave unset for the managed service) | `https://api.totalreclaw.xyz` |
| `TOTALRECLAW_SELF_HOSTED` | Self-hosted mode is not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). Leave it unset: with any value except `false`, `0`, `no` or `off`, every tool answers only that the mode is not available | unset |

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

The server reads the first of these that it finds:

1. `TOTALRECLAW_RECOVERY_PHRASE` (deprecated, still works).
2. `~/.totalreclaw/credentials.json` with `"version": 2`: a `derived-bundle-v1`
   bundle, which holds derived keys and a signing key, never the phrase.
3. `~/.totalreclaw/credentials.json` with a phrase (what pairing writes).

Compared with Hermes, this server cannot read a phrase or bundle kept in the
system keychain, has no external secret manager, does not turn a phrase file
into a bundle, and does not pair with a bundle yet. With a keychain file or an
unknown `version` it starts unconfigured, every tool says why, and
`totalreclaw_pair` does not write over the file. A `version: 2` bundle that
fails validation stops the server at startup. Full contract:
[client consistency](../docs/specs/totalreclaw/client-consistency.md#credential-material).

## Free Tier & Pricing

- **Free tier** — 250 memories/month on Gnosis mainnet. Permanent storage. Cosine dedup (paraphrase detection). E2E encrypted. No credit card required.
- **Pro tier** — a higher write limit (3,000 memories/month on Gnosis mainnet, permanent), import (in Hermes and OpenClaw), and a custom extraction interval. Pay via the `totalreclaw_upgrade` tool or visit <https://totalreclaw.xyz/pricing>.

Pay with card via Stripe. Use `totalreclaw_status` to check current pricing. Counter resets monthly.

## Development

```bash
npm run build    # Build
npm test         # Run tests
npm run lint     # Lint
```

## Learn More

- [Client setup](../docs/guides/client-setup-v1.md) — one guide per app
- [Memory types guide](../docs/guides/memory-types-guide.md) — what gets stored and natural-language overrides
- [v1 migration guide](../docs/guides/v1-migration.md) — upgrading from v0
- [Environment variables](../docs/guides/env-vars-reference.md) — the 5 env vars that matter
- [Feature comparison](../docs/guides/feature-comparison.md) — what works on each client
- [IronClaw setup guide](../docs/guides/ironclaw-setup.md) — full walkthrough for IronClaw (NEAR AI) agents
- [totalreclaw.xyz](https://totalreclaw.xyz)
- [Main repository](https://github.com/graphprotocol/totalreclaw)

## License

MIT
