# Importing from ChatGPT

TotalReclaw can import your ChatGPT conversation history and saved memories, so everything ChatGPT knows about you is encrypted and portable across any AI agent.

---

## Two Import Methods

ChatGPT stores your data in two places. You can import from either or both.

| Method | What it contains | Best for |
|--------|-----------------|----------|
| **ChatGPT Memories** (recommended) | Pre-curated facts ChatGPT saved about you | Quick import, high-quality facts |
| **conversations.json** | Full conversation export with all messages | Comprehensive extraction (slower, LLM-driven) |

---

## Method 1: Import ChatGPT Memories (Recommended)

ChatGPT's memory feature stores curated facts about you -- the same kind of atomic facts TotalReclaw stores. This is the fastest and highest-quality import path.

### Step 1: Export your ChatGPT memories

1. Open [ChatGPT](https://chatgpt.com)
2. Click your profile icon (bottom left) -> **Settings**
3. Go to **Personalization** -> **Memory**
4. Click **Manage** to see all saved memories
5. Select all the text and copy it (Ctrl+A / Cmd+A, then Ctrl+C / Cmd+C)

### Step 2: Import into TotalReclaw

Tell your agent:

> "Import my ChatGPT memories into TotalReclaw"

Then paste the copied text when asked. Or provide it directly:

> "Import these ChatGPT memories: [paste text]"

In Hermes and MCP, the agent calls `totalreclaw_import_from` with `source: "chatgpt"` and your pasted content. On OpenClaw, save the text to a file and run `openclaw totalreclaw import from chatgpt --file <path>`. Each line is run through an LLM extraction pass that classifies it and normalises it into an atomic fact, then encrypted into your TotalReclaw vault.

### What to expect

ChatGPT memories are already curated facts (e.g., "User prefers dark mode", "User works at Acme Corp"), so they import cleanly with minimal noise. A typical import of 50-100 memories takes 1-2 minutes — the bottleneck is the LLM extraction pass, not network or storage.

---

## Method 2: Import conversations.json

The full data export contains every conversation you have had with ChatGPT. TotalReclaw uses **LLM extraction** to identify facts, preferences, decisions, and other personal context from your conversations.

### Step 1: Export your ChatGPT data

1. Open [ChatGPT](https://chatgpt.com)
2. Click your profile icon (bottom left) -> **Settings**
3. Go to **Data Controls**
4. Click **Export data** -> **Confirm export**
5. ChatGPT sends a download link to your email (may take a few minutes to hours)
6. Download the archive — **no need to unzip it**

### Step 2: Import into TotalReclaw

Tell your agent:

> "Import my ChatGPT export from /path/to/chatgpt-export.zip"

The zip works as-is: TotalReclaw reads the conversation files inside it directly (recent exports split them across `conversations-000.json`, `conversations-001.json`, ...). An unpacked export folder or a single `conversations.json` works too. Small exports can also be pasted as JSON content, but for anything sizeable the file path is recommended (drag-and-drop is the preferred path in Hermes).

In Hermes and MCP, the agent calls `totalreclaw_import_from` with `source: "chatgpt"` and the file path or content. On OpenClaw, the command reads one file, not a zip or a folder: unzip the export first and run `openclaw totalreclaw import from chatgpt --file <path to conversations.json>`, once for each `conversations-NNN.json` if the export is split.

### How extraction works

TotalReclaw uses **LLM extraction** (not pattern matching) to identify facts from your conversation history. The pipeline is:

1. **Parse**: walk each conversation's mapping tree along the canonical thread (the messages you actually kept — edited or regenerated drafts are skipped) and pull user + assistant messages with their original timestamps. Both roles are included because the assistant's response often clarifies what the user meant. Each ChatGPT conversation becomes one session in your vault, with its own summary card (Crystal), so imported memory stays organized by conversation instead of arriving as loose facts.
2. **Chunk**: split each conversation into batches of ~20 messages (`CHUNK_SIZE`). Large conversations become multiple chunks (`part 1/N`, `part 2/N`, ...).
3. **Extract**: each chunk is run through an LLM (the host's LLM on MCP integrations; your gateway's LLM on OpenClaw; Hermes' configured LLM otherwise). The LLM identifies facts, preferences, decisions, goals, and context.
4. **Triage + profile**: extracted facts are deduplicated and merged into a coherent profile via the smart-import pipeline (see [`rust/totalreclaw-core/src/smart_import.rs`](https://github.com/graphprotocol/totalreclaw/blob/main/rust/totalreclaw-core/src/smart_import.rs) for the schema).
5. **Encrypt + store**: each surviving fact is encrypted with your TotalReclaw key (XChaCha20-Poly1305), fingerprinted for dedup (not on the MCP server in self-hosted mode, #784), and stored.

### What to expect

Because extraction is LLM-driven and runs per-chunk, processing time scales with the number of conversations:

- **Small exports** (<50 chunks, ~1000 messages): ~30 seconds
- **Typical exports** (a few hundred conversations): 5-15 minutes
- **Large exports** (3,000+ conversations): 10-60+ minutes depending on your LLM provider and rate limits
- **A pause asked by the service** (HTTP 429, Hermes): a large import waits and goes on by itself, up to about an hour for one write; the import status says until when. A small import and `totalreclaw_import_batch` stop and say after what time to run it again. If Hermes stops during a pause, run the same import again.

On OpenClaw, `import from` runs until the import is done and shows its progress; leave it running. If it is stopped (Ctrl-C, a closed terminal, a time limit), run it again with `--resume <id>`; it prints that command at the start. `nohup` does not keep it running after the terminal closes: the command still stops on that signal. In Hermes the import runs in the **background**: you can keep chatting with your agent and ask "how's the import?" at any time. On MCP integrations (Claude Desktop, Claude Code, Cursor, Windsurf; self-hosted server only), the host's LLM drives the extraction loop one chunk per turn, so you'll see chunks process in the foreground. Self-hosted mode does not work at present: `@totalreclaw/client`, used by the MCP server, and `server/` do not speak the same protocol, so nothing can be stored, recalled, forgotten, exported or imported ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).

### Privacy disclosure

LLM extraction sends your conversation content **in cleartext** to your LLM provider. In Hermes and MCP, before the import starts, your agent will show an explicit privacy disclosure naming the provider (e.g., "Anthropic via Claude on Hermes", "OpenAI via your OpenClaw gateway") and ask for explicit confirmation. The LLM provider set up for extraction receives the conversations in cleartext and can read them.

On OpenClaw, import is a terminal command (`openclaw totalreclaw import from chatgpt --file <path>`), not an agent tool. The command says which provider gets the text and asks before it starts; a script or agent shell passes `--yes`.

If you don't want to expose conversation content to your LLM, use **Method 1 (ChatGPT memories)** — the memories are already pre-curated short facts, and while they still go through LLM normalisation, the surface area is far smaller than full conversations.

---

## Dry Run First

Always preview before importing:

> "Import my ChatGPT memories with dry run first"

On OpenClaw, add `--dry-run` to the command: `openclaw totalreclaw import from chatgpt --file <path> --dry-run`.

This parses your data and shows an estimate: the number of parts, the memories and the minutes. Review and confirm before running the actual import.

---

## File size limits

- **Hard cap**: 500 MB per import file. Larger files are rejected up-front with guidance to split.
- **RAM check**: an import needs free RAM of about 2× the file size. If there is less, it stops with a clear error before it loads the file. Split the export, or use a machine with more memory.

---

## Tier gating

- **Import is a Pro feature on the managed service.** On the free tier, Hermes and OpenClaw stop before they extract or store anything and offer the upgrade link. If TotalReclaw cannot check your plan (for example, the billing service is briefly unreachable), the import does not start; try again a minute later.
- **Pro tier**: up to 3,000 memories/month (see [totalreclaw.xyz/pricing](https://totalreclaw.xyz/pricing)). Every imported memory counts toward that monthly allowance. Run a dry run first: it shows the estimated number of memories and the time the import will take, without storing anything.
- **Self-hosted server**: no tier limits.

---

## After Import

Imported memories behave identically to natively stored ones:

- **Searchable immediately** via `totalreclaw_recall`
- **Encrypted** with your recovery phrase (XChaCha20-Poly1305)
- **Tagged** with `import_source:chatgpt` for filtering
- **Deduplicated** -- re-importing the same data skips duplicates automatically (content fingerprint), except imports through the MCP server in self-hosted mode, which would store duplicates once that mode works ([#784](https://github.com/graphprotocol/totalreclaw/issues/784))

---

## Abort + resume

- **Abort**: in Hermes, say "stop the import"; on OpenClaw, press Ctrl-C (you can resume) or run `openclaw totalreclaw import abort <id>` (ends it for good). The import stops at the next chunk boundary. On OpenClaw the command ends within a few seconds, so the part being stored can be stored again on resume. Already-stored facts stay (dedup makes resume idempotent, except imports through the MCP server in self-hosted mode, which would store duplicates once that mode works ([#784](https://github.com/graphprotocol/totalreclaw/issues/784))).
- **Resume**: re-run the import with the same file (not in self-hosted MCP mode, which would store duplicates once it works, #784). State persists in `~/.totalreclaw/import-state/<import_id>.json`; on OpenClaw a resumed import reads only the parts that were not read yet. In Hermes, a restart ends a running import: run the same import again, and finished parts are skipped. On OpenClaw the gateway resumes an import on its own at its next start if the previous run was less than 1 hour ago, and an import has at most one running copy. An import that you stopped is not picked up by the gateway: run `openclaw totalreclaw import from <source> --file <path> --resume <import_id>` to go on.

---

## Tips

- **Start with memories, not conversations.** ChatGPT memories are pre-curated and import cleanly with minimal LLM cost. The full conversation export is noisier and costs more LLM tokens.
- **Review after import.** Run `totalreclaw_recall` with a few queries to verify the imported facts make sense.
- **Curate manually if needed.** Use `totalreclaw_forget` to remove any imported facts that are outdated or incorrect.
