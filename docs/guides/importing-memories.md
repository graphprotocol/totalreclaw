# Importing Memories into TotalReclaw

TotalReclaw can import memories from external AI memory systems, so you can consolidate fragmented memory from other tools into a single encrypted vault. All imported data is encrypted client-side with your key before reaching the server — the same E2EE guarantee as natively stored memories.

---

## Supported Sources

| Source | Method | Status |
|--------|--------|--------|
| **Mem0** (mem0.ai) | Live API fetch | Fully supported, E2E validated |
| **MCP Memory Server** (`@modelcontextprotocol/server-memory`) | JSONL file import | Supported (unit tested) |
| **ChatGPT** | Conversations.json or memory text | Supported (unit tested) |
| **Claude** | Memory text | Supported (unit tested) |
| **Gemini** (Google) | Google Takeout HTML (conversation history) | Supported |

---

## How It Works

```
Source System (e.g., Mem0)
        |
        v  (fetch via API or read file)
+-------------------+
|   Your Device     |
|                   |
|  1. Fetch/parse   |
|  2. Encrypt       |  ← XChaCha20-Poly1305 with your key
|  3. Generate LSH  |  ← Blind search indices
|  4. Fingerprint   |  ← Content dedup hash
|  5. Store         |
+-------------------+
        |
        v  (encrypted blobs + search tags)
   TotalReclaw Server
```

Key properties:

- **End-to-end encrypted** — Mem0 and MCP Memory data is fetched and processed on your device. Imports that use LLM extraction (ChatGPT, Claude, Gemini) send the conversation text in cleartext to the LLM provider set up for extraction, which can read it. The TotalReclaw server never receives the memory text unencrypted. See [what the search tags reveal](../SECURITY.md#what-the-search-tags-reveal).
- **Idempotent** — Content fingerprint dedup means running the same import twice won't create duplicates, except imports through the MCP server in self-hosted mode, which would store duplicates once that mode works ([#784](https://github.com/graphprotocol/totalreclaw/issues/784)).
- **Searchable immediately** — Imported memories get the same blind indices and embeddings as natively stored ones. They appear in recall results right away.

---

## Importing from Mem0

### What You Need

In Hermes, import a Mem0 export file (see "File-based import" below): the Hermes import does not take an API key.

1. A **Mem0 API key** — get it from [app.mem0.ai](https://app.mem0.ai) → Settings → API Keys.
2. Your **Mem0 user ID** (optional — defaults to `"user"`). This is the `user_id` you used when storing memories via the Mem0 API or SDK.

### Usage

Do not type the API key into the chat.

On OpenClaw, run this in your terminal:

```bash
openclaw totalreclaw import from mem0 --api-key <key> [--source-user-id <id>] [--dry-run]
```

In Hermes, import a Mem0 export file instead: see "File-based import" below.

### What Happens

1. The import fetches all memories from the Mem0 REST API (`GET /v1/memories/?user_id=...`), paginating automatically.
2. Each memory's text is encrypted with your TotalReclaw encryption key (XChaCha20-Poly1305).
3. Blind search indices (LSH buckets + word trapdoors) are generated so the encrypted memories are searchable.
4. A content fingerprint (HMAC-SHA256) is generated to prevent future duplicates (not sent by the MCP server in self-hosted mode, #784).
5. Each encrypted memory is stored on the TotalReclaw server (or on-chain if using the managed service).

### Expected Output

> "Successfully imported 42 memories from Mem0. All 42 memories were imported with no skipped entries."

If some memories were already imported previously:

> "Imported 42 memories from Mem0. 38 new, 4 skipped (duplicates)."

### Important Notes

- **Mem0's extraction is lossy.** Mem0 uses its own LLM to extract facts from your conversations. Not every message produces a memory — only what Mem0's model deemed important. The import brings over exactly what Mem0 stored, not the original conversations.
- **Mem0 API key is used once.** The key is only used during the import to fetch your data. It is not stored by TotalReclaw.
- **File-based import.** If you have a Mem0 JSON export file (from their data export feature), you can also import it directly without an API key. In Hermes, ask: "Import my Mem0 memories from this file: [paste JSON or provide path]." On OpenClaw, use `--content "$(cat export.json)"`: the Mem0 import does not read `--file`.

---

## Importing from MCP Memory Server

### What You Need

1. The JSONL knowledge graph file produced by `@modelcontextprotocol/server-memory`. This is typically stored at the path configured in your MCP client (e.g., `~/.mcp-memory/memory.jsonl`).

### Usage

On OpenClaw, run `openclaw totalreclaw import from mcp-memory --file ~/.mcp-memory/memory.jsonl`. In Hermes, ask your agent:

> "Import my memories from MCP Memory Server at ~/.mcp-memory/memory.jsonl"

The agent calls `totalreclaw_import_from` with:

| Parameter | Description | Required |
|-----------|-------------|----------|
| `source` | `"mcp-memory"` | Yes |
| `file_path` | Path to the JSONL file | Yes |

### What Happens

1. The JSONL file is parsed. Each line contains an entity, relation, or observation from the MCP Memory knowledge graph.
2. Observations (the actual factual content) are extracted and converted to TotalReclaw memory format.
3. Each observation is encrypted, indexed, fingerprinted, and stored — same as Mem0 import.

### Important Notes

- **Entities and relations are preserved as context** within the imported observations. For example, an observation "Prefers dark mode" attached to entity "Alice" is stored as "Alice: Prefers dark mode".
- **The JSONL file is read locally** — it never leaves your device unencrypted.

---

## After Import

Once imported, your memories behave identically to natively stored ones:

- **Auto-recall** (OpenClaw plugin) — imported memories are injected into agent context when relevant, just like any other memory.
- **Explicit recall** — `totalreclaw_recall` searches across all memories, including imported ones.
- **Export** — `totalreclaw_export` includes imported memories in the export.
- **Forget** — you can delete individual imported memories with `totalreclaw_forget`.

There is no distinction between "imported" and "native" memories after import. They are all encrypted blobs with blind indices.

---

## Availability

| Platform | Available | Notes |
|----------|-----------|-------|
| **OpenClaw plugin** | Yes | Terminal command `openclaw totalreclaw import from <source>` (also `import status` / `import abort <importId>`); not an agent tool |
| **MCP server** (Claude Desktop, Codex, Claude Code, Cursor, Windsurf) | Not available | `totalreclaw_import_from` refuses on the managed service |
| **Hermes Agent** | Yes | `totalreclaw_import_from` tool; native Python adapters + import engine |
| **ZeroClaw** | No | Not implemented |

**Storage mode support:** On the **managed service**, import works in OpenClaw and Hermes and is a Pro feature; each imported memory is written on-chain via the relay and counts toward your monthly allowance. Self-hosted mode does not work at present: `@totalreclaw/client`, used by the MCP server, and `server/` do not speak the same protocol, so nothing can be stored, recalled, forgotten, exported or imported ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).

**Which files (Hermes):** import tools do not read files from the TotalReclaw folder (`~/.totalreclaw`, or the state folder or credentials file you configured), and they read normal files only (for ChatGPT, also an unpacked export folder). Keep your export somewhere else. Downloads use http and https only.

---

## When a Hermes Import Does Not Finish

In Hermes, an import is "completed" only when every part of the export was extracted and every extracted memory is in your vault. It stays open when:

- no model is configured, the model call fails, or the model's reply is cut off or cannot be read (another model may help),
- your monthly memory allowance ends during the import, or
- a write fails.

The answer, `totalreclaw_import_status` and the import state file say how many parts are open, how many memories were not stored, and why. The status is `failed`.

Fix the cause, then run the same import again. Parts that were imported completely are skipped. A part whose memories were only partly stored is extracted again, which can rarely store a memory twice.

What was imported is remembered per account on this computer. A list written by an earlier version names no account. It is used only when your vault already holds memories imported from that source.

Memories that look sensitive (for example a card number) are left out. The import says how many and of which category.

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| "Invalid API key" (Mem0) | Verify your key starts with `m0-` and hasn't expired. Get a new one at [app.mem0.ai](https://app.mem0.ai). |
| "No memories found" (Mem0) | Check your `source_user_id`. The default is `"user"` but you may have used a different ID. |
| Import succeeded but recall doesn't find them | Wait a few seconds for indexing, then try an explicit recall: "Use totalreclaw_recall to search for [topic]." |
| "File not found" (MCP Memory) | Provide the full absolute path to the JSONL file. |
| Duplicates after re-import | Content fingerprint dedup prevents this, except imports through the MCP server in self-hosted mode, which would store duplicates once that mode works ([#784](https://github.com/graphprotocol/totalreclaw/issues/784)). |

---

## Importing from ChatGPT

See the dedicated guide: **[Importing from ChatGPT](importing-from-chatgpt.md)**

Two formats supported:
- **ChatGPT Memories** (recommended) — copy from Settings -> Personalization -> Memory -> Manage
- **conversations.json** — full data export from Settings -> Data Controls -> Export Data

---

## Importing from Claude

See the dedicated guide: **[Importing from Claude](importing-from-claude.md)**

Copy your memories from Claude: Settings -> Memory -> select all and copy.

---

## Importing from Gemini

See the dedicated guide: **[Importing from Gemini](importing-from-gemini.md)**

Export from [takeout.google.com](https://takeout.google.com) (select **Gemini Apps**), then import the `My Activity.html` file from the unzipped archive. Uses LLM extraction with a privacy disclosure before extraction starts.

---

## Future Import Sources

The following sources are planned but not yet implemented:

- **MemoClaw** (memoclaw.com) — via their API (SDK is MIT-licensed)
- **Zep** (getzep.com) — session-based memory with facts and summaries
- **LanceDB** — local or cloud vector store export
- **QMD** — OpenClaw's native memory system
- **Generic JSON/CSV** -- catch-all for other tools

Track progress and request additional sources via [GitHub Issues](https://github.com/graphprotocol/totalreclaw/issues).
