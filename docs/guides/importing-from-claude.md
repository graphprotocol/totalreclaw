# Importing from Claude

TotalReclaw can import your Claude memory, so the facts Claude has learned about you are encrypted and available across any AI agent.

---

## Step 1: Export your Claude memories

1. Open [Claude](https://claude.ai)
2. Click your profile icon (bottom left) -> **Settings**
3. Go to **Memory**
4. Select all the text and copy it (Ctrl+A / Cmd+A, then Ctrl+C / Cmd+C)

Claude memories are plain text, typically one fact per line. Some entries may include date prefixes like `[2026-03-15] - User prefers TypeScript`.

---

## Step 2: Import into TotalReclaw

Tell your agent:

> "Import my Claude memories into TotalReclaw"

Then paste the copied text when asked. Or provide it directly:

> "Import these Claude memories: [paste text]"

In Hermes and MCP, the agent calls `totalreclaw_import_from` with `source: "claude"` and your pasted content. On OpenClaw, save the text to a file and run `openclaw totalreclaw import from claude --file <path>`.

---

## How it works

The Claude adapter:

1. Splits the text into individual lines (one memory per line)
2. Strips formatting markers (bullet points, numbered lists, date prefixes)
3. Sends groups of about 20 lines to the LLM provider set up for extraction, which turns them into memories with a type
4. Encrypts and stores each memory in your TotalReclaw vault

The LLM provider receives the text in cleartext and can read it. In Hermes, your agent names the provider and asks for your consent before the import starts.

---

## Dry Run First

Always preview before importing:

> "Import my Claude memories with dry run first"

This parses your data and shows an estimate without storing anything. Review and confirm before running the actual import.

---

## After Import

Imported memories behave identically to natively stored ones:

- **Searchable immediately** via `totalreclaw_recall`
- **Encrypted** with your recovery phrase (XChaCha20-Poly1305)
- **Tagged** with `import_source:claude` for filtering
- **Deduplicated** -- re-importing the same data skips duplicates automatically

---

## Example

Input (copied from Claude Settings -> Memory):

```
[2026-03-15] - User prefers TypeScript over JavaScript
User works at a startup in Berlin
- User decided to use PostgreSQL because the data is relational
User wants to learn machine learning this year
```

Result:

| Memory | Type |
|--------|------|
| User prefers TypeScript over JavaScript | preference |
| User works at a startup in Berlin | claim |
| User decided to use PostgreSQL because the data is relational | claim, with the reason |
| User wants to learn machine learning this year | commitment |

The model decides the wording and the type, so your result can differ. All memories are encrypted and stored in your TotalReclaw vault.

---

## Tips

- **Claude memories are already curated.** Unlike a full conversation export, these are atomic facts that import cleanly with no noise.
- **Where it works.** OpenClaw (`openclaw totalreclaw import from claude`) and Hermes (`totalreclaw_import_from`) on the managed service, where import is a Pro feature. MCP hosts such as Claude Desktop cannot import yet. Self-hosted mode does not work at present: `@totalreclaw/client`, used by the MCP server, and `server/` do not speak the same protocol, so nothing can be stored, recalled, forgotten, exported or imported ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)).
