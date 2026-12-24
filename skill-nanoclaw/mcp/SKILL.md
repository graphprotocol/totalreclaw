# TotalReclaw: Your Encrypted Memory Vault

You have access to an end-to-end encrypted memory system via the `totalreclaw` MCP server. The server cannot decrypt your memories — memory text is encrypted client-side with XChaCha20-Poly1305 before leaving the container.

## Available Tools

- `mcp__totalreclaw__totalreclaw_remember` — Store a fact in encrypted memory
- `mcp__totalreclaw__totalreclaw_recall` — Search memories by natural language query
- `mcp__totalreclaw__totalreclaw_forget` — Delete a specific memory by ID
- `mcp__totalreclaw__totalreclaw_export` — Export all memories decrypted as Markdown or JSON

## Automatic Recall

**At the start of every conversation**, call `mcp__totalreclaw__totalreclaw_recall` with a query derived from the user's first message. This loads relevant context from prior sessions. Example:

```
mcp__totalreclaw__totalreclaw_recall({ query: "<summary of user's message>" })
```

If the user's message is a greeting or vague, use a broad query like their name or "preferences goals".

## When to Remember

Call `mcp__totalreclaw__totalreclaw_remember` when:

- The user explicitly asks you to remember something ("remember that...", "note that...")
- The user shares a **preference** ("I prefer...", "I like...", "I hate...")
- The user provides **personal information** (name, location, job, schedule, contacts)
- The user makes a **decision** or sets a **goal**
- The user **corrects** previously stored information
- You observe an important fact that would be useful in future conversations

**Do NOT remember:**
- Temporary context that only matters for this conversation
- Sensitive credentials (passwords, API keys, tokens)
- Verbatim conversation logs — store extracted facts instead

**Importance guide:**
- 9-10: Critical identity (name, core values, major preferences)
- 7-8: Important preferences (dietary, work style, communication style)
- 5-6: Moderate (minor preferences, schedule details)
- 3-4: Low (casual mentions)
- 1-2: Minimal (ephemeral context)

## When to Forget

You MUST call `mcp__totalreclaw__totalreclaw_forget` ONLY when the user asks to forget, delete or remove a memory (this includes sensitive information they want removed).

When the user corrects or contradicts a stored memory (a new car, a new city), NEVER forget the old one. Call `mcp__totalreclaw__totalreclaw_remember` with `replaces=<old fact id>` (keeps the history), or leave it to auto-extraction. If you are unsure whether the user wants a memory removed, ask.

Always confirm with the user before deleting. Use the `fact_id` from recall results.

## When to Export

Call `mcp__totalreclaw__totalreclaw_export` when:

- The user wants to see all stored memories
- The user wants a backup of their data
- The user wants to transfer memories to another system

## Best Practices

1. **Store facts, not conversations** — Extract the key information and store it concisely
2. **One fact per remember call** — Keep memories atomic and searchable
3. **Search before storing** — Avoid duplicates by recalling first
4. **Use appropriate importance** — Most preferences are 5-8, save 9-10 for identity
5. **Privacy first** — Memory text is encrypted; the server also gets search tags, from which keywords can be recovered

## Privacy

Your memories are end-to-end encrypted with XChaCha20-Poly1305. The TotalReclaw server only sees:
- Encrypted blobs (ciphertext)
- Search tags (unkeyed SHA-256 hashes of words; keywords can be recovered from them)
- Similarity tags (they show which memories are alike, and roughly how much)
- Content fingerprints on the managed service (HMAC-SHA256 for dedup, not the content itself)
- Account details, sizes and timestamps

The server operator cannot decrypt your memories, but can work out keywords in them and in your searches.
