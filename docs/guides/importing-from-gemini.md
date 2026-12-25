# Importing from Gemini

TotalReclaw can import your Gemini conversation history, so the personal facts, preferences, and decisions Google's AI has learned about you are encrypted and portable across any AI agent.

Google doesn't have a dedicated "memory" feature like ChatGPT or Claude, but your Gemini conversation history contains the same kind of personal context. TotalReclaw extracts it from the Google Takeout export.

---

## Step 1: Export from Google Takeout

1. Go to [takeout.google.com](https://takeout.google.com)
2. Click **Deselect all**
3. Scroll down and select **Gemini Apps** only
4. Click **Next step** -> **Create export**
5. Wait for the email with the download link (usually 1-5 minutes; can be longer for very active accounts)
6. Download and unzip the archive
7. Find the file at: `Takeout/My Activity/Gemini Apps/My Activity.html`

**HTML is the default and works fully** — that's what most people get, so just use it. If you want the JSON format instead (a more stable, documented schema), look for the per-product format toggle next to "Gemini Apps" on the Takeout page and switch it to **JSON** — but the toggle is easy to miss, and HTML imports just as completely (`MyActivity.json` is also accepted automatically if you have it).

> **Heads up:** in Takeout, the data lives under **My Activity → Gemini Apps**, *not* the top-level "Gemini" product (that one only exports your custom Gems, not chats). Gemini Apps Activity must have been **on** when the chats happened, or there's no history to export.

Both the JSON and HTML files are accepted. The adapter auto-detects the format — you don't pick anything in TotalReclaw.

### Alternative: "Saved info"

Gemini's [**Saved info**](https://gemini.google.com/saved-info) page (the personal facts Gemini remembers about you) is **not** exportable as a file. To import it, open the page, copy the bullet list, and paste it to your agent:

> "Import these into TotalReclaw as Gemini saved info: «paste the bullets»"

In Hermes and MCP, the agent passes the pasted text to `totalreclaw_import_from` with `source: "gemini"`; the adapter recognises a plain-text bullet list and treats each line as a memory. On OpenClaw, save the text to a file and run `openclaw totalreclaw import from gemini --file <path>`.

---

## Step 2: Import into TotalReclaw

Ask your agent:

> "Import my Gemini conversation history from ~/Downloads/Takeout/My Activity/Gemini Apps/My Activity.html"

Or, in Hermes, just drag the HTML file into the chat — drag-and-drop is the preferred input path.

In Hermes and MCP, the agent calls `totalreclaw_import_from` with `source: "gemini"` and the file path. On OpenClaw, the command reads one file, not a zip or a folder: unzip the export first and run `openclaw totalreclaw import from gemini --file <path to My Activity.html or MyActivity.json>`.

The flow:

1. **Dry run first**: the tool returns an estimate: the number of parts, the memories and the minutes.
2. **Privacy disclosure**: the agent shows what will be sent to your LLM provider for extraction (see [Privacy disclosure](#privacy-disclosure) below) and asks for explicit confirmation.
3. **Extraction**: on OpenClaw, the `import from` command runs until the import is done and shows its progress. In Hermes it runs in the background, and you can ask "how's the import?" at any time.
4. **Foreground execution** (MCP hosts — Claude Desktop, Claude Code, Cursor, Windsurf; self-hosted server only): your host's LLM drives the extraction loop one chunk per turn. Self-hosted mode does not work at present: `@totalreclaw/client`, used by the MCP server, and `server/` do not speak the same protocol, so nothing can be stored, recalled, forgotten, exported or imported ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).
5. **Completion notification**: when the import finishes, your agent injects a system message on your next turn — e.g., *"Import done. 234 memories stored, 18 dups skipped."*

---

## How extraction works

TotalReclaw uses **LLM extraction** to identify facts from your Gemini conversations:

1. **Parse**: read the export and pull out individual Gemini turns (user prompt + Gemini response) with their timestamps.
   - **JSON (`MyActivity.json`)**: each record's `title` holds the prompt (the leading `Prompted ` marker is stripped), `subtitles[].name` (or `description`) holds Gemini's reply, and `time` is already ISO 8601. Records whose `header` isn't a Gemini one are skipped, so a combined My Activity export won't pull in Search/Maps activity.
   - **HTML (`My Activity.html`)**: turns are scraped from `outer-cell` divs; timestamps come from Google's `D MMM YYYY, HH:MM:SS TZ` format (e.g., `1 Apr 2026, 18:39:35 WEST`) and are normalised to ISO 8601.
   - **Saved-info paste**: each non-empty line (bullet markers stripped) becomes one memory item directly.
2. **Sessionise**: group consecutive turns into pseudo-sessions, splitting whenever the gap between turns exceeds 30 minutes. This recovers a conversation structure Takeout doesn't preserve directly.
3. **Chunk**: split each session into batches of ~20 messages (`CHUNK_SIZE`).
4. **Semantic session grouping (per-turn)**: chunks are re-grouped into semantic sessions by a centroid-walk segmenter that runs over **individual turns** — each carrying its own timestamp — using a 30-minute time gap plus a 0.55 cosine topic-shift threshold (embedding is local, never an LLM). One Crystal (session summary) is minted per multi-turn session. A chunk whose turns straddle a topic or time boundary mid-chunk is split so each fact lands in the session it belongs to, rather than being assigned wholesale to the chunk's first turn (the per-turn fidelity improvement in #368).
5. **Extract**: each chunk (or per-session slice of a straddling chunk) is run through an LLM (the host's LLM on MCP integrations; your gateway's LLM on OpenClaw; Hermes' configured LLM otherwise). The LLM identifies facts, preferences, decisions, goals, and context. Generic Q&A turns (recipe lookups, product searches, weather) typically produce zero facts — only personal, long-term-valuable information is extracted.
6. **Triage + profile**: extracted facts are deduplicated and merged into a coherent profile via the smart-import pipeline.
7. **Encrypt + store**: each surviving fact is encrypted with your TotalReclaw key (XChaCha20-Poly1305), fingerprinted for dedup, and stored.

---

## Privacy disclosure

LLM extraction sends your Gemini conversation content **in cleartext** to your LLM provider. In Hermes and MCP, before the import starts, your agent will show an explicit privacy disclosure naming the provider (e.g., "Anthropic via Claude on Hermes", "OpenAI via your OpenClaw gateway") and ask for explicit confirmation. The LLM provider set up for extraction receives the conversations in cleartext and can read them.

On OpenClaw, import is a terminal command (`openclaw totalreclaw import from gemini --file <path>`), not an agent tool. The command says which provider gets the text and asks before it starts; a script or agent shell passes `--yes`.

This is the same trade-off that applies to the `conversations.json` path for ChatGPT and is documented up-front. Inline "memory" sources like ChatGPT Memories or Claude memories have a smaller surface area because the data is already pre-curated short facts; full conversation imports (Gemini Takeout, ChatGPT conversations.json) involve the entire chat history.

---

## What gets imported

- ✅ Text conversations from Gemini Apps (web + mobile)
- ✅ Timestamps + session boundaries (30-minute gap heuristic)
- ❌ Attachments — images, PDFs, audio in the Gemini export are not imported. Only text turns.
- ❌ Gemini-in-Workspace activity that doesn't land in My Activity (e.g., Smart Reply suggestions)

---

## File size + RAM limits

- **Hard cap**: 500 MB per import file. Larger exports are rejected up-front with guidance to split.
- **RAM check**: an import needs free RAM of about 2× the file size. If there is less, it stops with a clear error before it loads the file.
- **Large exports** (3,000+ conversations): expect 10-60+ minutes depending on your LLM provider and rate limits. On OpenClaw, leave the command running; if it is stopped, `--resume <id>` goes on. In Hermes you can keep using your agent during the import.

---

## Tier gating

- **Import is a Pro feature on the managed service.** On the free tier, Hermes and OpenClaw stop before they extract or store anything and offer the upgrade link. If TotalReclaw cannot check your plan (for example, the billing service is briefly unreachable), the import does not start; try again a minute later.
- **Pro tier**: up to 3,000 memories/month (see [totalreclaw.xyz/pricing](https://totalreclaw.xyz/pricing)). Every imported memory counts toward that monthly allowance. Run a dry run first: it shows the estimated number of memories and the time the import will take, without storing anything.
- **Self-hosted server**: no tier limits.

---

## Dry Run First

Always preview before importing:

> "Import my Gemini history with dry run first"

On OpenClaw, add `--dry-run` to the command: `openclaw totalreclaw import from gemini --file <path> --dry-run`.

This parses the export and shows the estimate without storing anything. Review and confirm before running the actual import.

---

## Abort + resume

- **Abort**: in Hermes, say "stop the import"; on OpenClaw, press Ctrl-C (you can resume) or run `openclaw totalreclaw import abort <id>`. The import stops at the next chunk boundary; on OpenClaw a second Ctrl-C ends it at once, and the part being stored can then be stored again on resume. Already-stored facts stay (dedup makes resume idempotent).
- **Resume**: re-run the import with the same file. State persists in `~/.totalreclaw/import-state/<import_id>.json`; the loop picks up from the last completed chunk. In Hermes, a restart ends a running import: run the same import again. On OpenClaw, the gateway resumes it on its own if the previous run was less than 1 hour ago.

---

## After Import

Imported memories behave identically to natively stored ones:

- **Searchable immediately** via `totalreclaw_recall`
- **Encrypted** with your recovery phrase (XChaCha20-Poly1305)
- **Tagged** with `import_source:gemini` for filtering
- **Deduplicated** -- re-importing the same export skips duplicates automatically (content fingerprint)

---

## Tips

- **Spot-check after import.** Run `totalreclaw_recall` with a few topic queries to verify the imported facts make sense.
- **Combine with ChatGPT + Claude imports.** Dedup is automatic — facts already stored from another source won't be duplicated.
- **Curate manually if needed.** Use `totalreclaw_forget` to remove any imported facts that are outdated or incorrect.
