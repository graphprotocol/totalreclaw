# Memory Deduplication & Consolidation

Over time, AI agents extract overlapping facts from conversations. "User prefers dark mode" might be stored five times across five sessions. Without dedup, your vault fills with redundant entries, wasting storage, slowing search, and diluting recall quality.

TotalReclaw prevents this at multiple layers -- all operating client-side, preserving the E2EE guarantee.

---

## How It Works

Deduplication happens at three levels, each catching duplicates the previous layer missed:

```
  Conversation
       |
       v
+------------------+
| Fact Extraction  |  LLM extracts atomic facts from conversation
+------------------+
       |
       v
+--------------------------+
| Layer 1: Exact           |  HMAC-SHA256 fingerprint match
| Fingerprint (server)     |  Catches verbatim duplicates
+--------------------------+
       |  (new facts only)
       v
+--------------------------+
| Layer 2: Within-Batch    |  Cosine similarity >= 0.9
| Dedup (client)           |  Catches paraphrases in same extraction
+--------------------------+
       |  (unique facts only)
       v
+--------------------------+
| Layer 3: Store-Time      |  Cosine similarity >= 0.85
| Dedup (client)           |  Catches cross-session duplicates
+--------------------------+
       |  (non-duplicate facts only)
       v
  Encrypted & Stored

                    +---------------------------+
  On demand ------> | Layer 4: Bulk             |
  ("consolidate")   | Consolidation (client)    |
                    | Cosine similarity >= 0.88 |
                    +---------------------------+
```

All semantic comparison (cosine similarity) happens on your device after decryption. The server receives encrypted blobs and hashed search tags.

---

## Three Layers of Dedup

| Layer | Where | Trigger | Method | Threshold | Scope |
|-------|-------|---------|--------|-----------|-------|
| **Exact Fingerprint** | Server | Every store | HMAC-SHA256 content hash | Exact match | All stored facts |
| **Within-Batch** | Client | Each extraction | Cosine similarity on embeddings | 0.9 | Facts in current batch |
| **Store-Time** | Client | Each store | Cosine similarity on encrypted embeddings | 0.85 | 200 nearest candidates in vault |
| **Bulk Consolidation** | Client | On-demand tool | Cosine similarity clustering | 0.88 | Entire vault |

---

## Store-Time Dedup

This is the primary cross-session dedup layer. It runs automatically every time a memory is about to be stored -- whether from auto-extraction (the `agent_end` hook) or an explicit "remember X" command.

### Flow

```
New fact: "User prefers dark mode for all editors"
       |
       v
+-------------------------------+
| 1. Generate embedding         |  (client-side, from plaintext)
+-------------------------------+
       |
       v
+-------------------------------+
| 2. Generate blind indices     |  (LSH buckets + word trapdoors)
+-------------------------------+
       |
       v
+-------------------------------+
| 3. Search vault via blind     |  Server returns up to 200
|    indices                    |  encrypted candidates
+-------------------------------+
       |
       v
+-------------------------------+
| 4. Decrypt candidates         |  (client-side, XChaCha20-Poly1305)
|    Extract their embeddings   |
+-------------------------------+
       |
       v
+-------------------------------+
| 5. Cosine similarity vs       |
|    each candidate             |
+-------------------------------+
       |
       +-- No match >= 0.85 --> STORE new fact normally
       |
       +-- Match found (>= 0.85):
               |
               +-- New importance >= existing --> SUPERSEDE
               |     Soft-delete old fact, store new
               |     (inherits the higher importance score)
               |
               +-- New importance < existing  --> SKIP
                     Don't store the new fact
```

### Examples

| Existing Fact | New Fact | Similarity | Outcome |
|---------------|----------|------------|---------|
| "User prefers dark mode" | "User likes dark themes in editors" | 0.91 | **Supersede** (newer, same importance) |
| "User works at Acme Corp as CTO" | "User works at Acme" | 0.87 | **Skip** (existing has more detail, higher importance) |
| "User prefers PostgreSQL" | "User switched to MySQL" | 0.72 | **Store** (below threshold -- semantically different) |
| "User lives in Berlin" | "User lives in Berlin" | 1.00 | **Blocked earlier** (exact fingerprint match at Layer 1) |

### Design Decisions

- **200 candidate limit** -- Searching the entire vault would be expensive (decrypt + embed + compare). Blind index search narrows to the most relevant 200, which is sufficient to catch near-duplicates since they share LSH buckets.
- **Fail-open** -- If embedding generation fails (model unavailable, context too short), the fact is stored normally. Better to have a duplicate than to lose a memory.
- **Importance-aware** -- A more detailed or more important version of a fact supersedes a less important one. A vague restatement of a high-importance fact is skipped.

### Hermes: one gate for every write

In the Python client (Hermes), auto-extraction, `totalreclaw_remember`, the USER.md mirror and reconcile all pass the same check before they store a fact. It compares the new fact with the facts the vault returns for it and with the facts written in the last 15 minutes, which the vault may not list yet.

- **Same text** (ignoring case, spacing and trailing punctuation): never stored twice. `totalreclaw_remember` answers `already_stored`.
- **Very similar text** (cosine >= 0.85, and from cosine 0.64 up for auto-extraction): auto-extraction asks the LLM the client already uses to judge each close pair, with at most two pairs per fact. A restatement is skipped. An update ("lives in Porto" after "lives in Lisbon") is stored, and the old fact is replaced. Before that, Hermes asks once more whether something changed or these are two separate facts ("uses the Calm app" and "plans to try Headspace"); two separate facts are both kept. Added detail replaces the shorter fact, also when both facts come from the same batch. A note that TotalReclaw inferred about you, the assistant's own words, or text taken from a document or a tool never replaces a fact you said: both are kept, also when the judge calls the new one added detail. To correct such a fact, say the change yourself or ask the agent to update it; until then both stay, and recall ranks what you said higher. TotalReclaw does not tell you when it keeps both. Not covered: memories stored before client 2.0 (they carry no source) and imported memories, which can still be replaced. A different fact is stored. A pinned fact is never judged or replaced. When the judge gets no answer, the old rules decide: a text at cosine 0.85 or more is skipped (except such a note next to the fact it may not replace; only an exact copy is skipped then). The same happens when the LLM is missing or `TOTALRECLAW_SAME_FACT_JUDGE` is `off`, which is for QA and incidents. `totalreclaw_remember` has no judge. It answers `possible_duplicate` with the stored text and its fact id. The agent then calls it again with `replaces=<fact_id>` to update that memory (the new text is stored and the old one is removed), or with `force=true` to keep both facts. If the text says the same thing, the agent does nothing. The USER.md mirror stores it, because it has no agent to ask. When a memory is replaced (`replaces`, an auto-extraction update or an edit of USER.md), the old one is removed only after the new one is confirmed on-chain. If that is not certain, both stay. An edit of USER.md never removes a pinned memory, or one that cannot be decrypted: the new line is stored next to it. If the old memory is not indexed yet or cannot be read right now, nothing is removed and a later pass tries again. If the new line restates a memory you once forgot, it is not stored and the old memory stays. After a `replaces` that is not confirmed yet, the agent is told to make the same call again once the new memory shows up, and that call removes the old one.
- **A shorter text contained in one stored fact** (every name of the new text appears in that fact; every content word appears too, or the two share a name other than the one that opens either sentence, such as a place or an employer; no relation word such as "sister" on only one side; cosine >= 0.65): `totalreclaw_remember` answers `possible_duplicate` with `match: "contained"`. Auto-extraction does not apply this rule and leaves the case to its LLM dedup context, because a changed value in the same slot scores in the same cosine band.
- **Pinned facts** are never replaced by this check. In managed mode, when you agree to replace one (`totalreclaw_remember` or, on OpenClaw, `memory_save`, with `replaces`), the new memory is stored, it is pinned too, and the old one is removed. A similar memory without a pin, such as the note that auto-extraction made of the same message, does not stop this and stays in the vault.

---

## Bulk Consolidation (not available yet)

> `totalreclaw_consolidate` is not available yet: the managed service has no batch delete, and self-hosted mode is not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). The tool only answers that. This section describes how it is meant to work. Today you can ask your agent to forget single duplicates.

For vaults that accumulated duplicates before store-time dedup was enabled, or after large imports, the `totalreclaw_consolidate` tool performs a one-time cleanup across the entire vault.

### When to Use

- After importing memories from another tool (Mem0, MCP Memory Server)
- If you suspect your vault has grown bloated with redundant facts
- Periodically, as a hygiene measure

### Usage

Ask your agent:

> "Clean up my memories"

Or more specifically:

> "Consolidate my memories with a dry run first"

The agent calls the `totalreclaw_consolidate` tool:

| Parameter | Description | Default |
|-----------|-------------|---------|
| `dry_run` | Preview clusters without deleting | `false` |

### How It Works

1. **Export** -- All memories are fetched from the vault (encrypted).
2. **Decrypt** -- All memories are decrypted client-side.
3. **Cluster** -- Facts are grouped by cosine similarity at threshold 0.88.
4. **Select representative** -- For each cluster, the best fact is kept based on:
   - Highest importance score (first priority)
   - Most recent timestamp (second priority)
   - Longest text (third priority -- more detail is better)
5. **Soft-delete** -- All non-representative facts in each cluster are soft-deleted.

### Dry Run Output

With `dry_run: true`, the tool returns the clusters it would merge without deleting anything:

```
Found 7 clusters with duplicates (23 facts → 7 after consolidation):

Cluster 1 (4 facts → 1):
  KEEP: "User prefers dark mode in all editors and terminals" (importance: 0.8)
  DELETE: "User likes dark mode" (importance: 0.5)
  DELETE: "User prefers dark themes" (importance: 0.5)
  DELETE: "Dark mode is preferred by user" (importance: 0.4)

Cluster 2 (3 facts → 1):
  KEEP: "User works at Acme Corp as CTO since 2024" (importance: 0.9)
  ...
```

### Limitations

- **Not available yet** -- Support for the managed service (on-chain soft-delete) is planned.
- **Full vault download** -- The tool downloads and decrypts all memories to perform clustering. For large vaults (10,000+ facts), this may take a minute.

---

## Configuration

Dedup is not user-configurable. Store-time near-duplicate detection,
exact-fingerprint dedup, and within-batch dedup are always on in v1 — the
`TOTALRECLAW_STORE_DEDUP` env var was removed in the v1 env cleanup. Bulk
consolidation is not available yet.

See [`docs/guides/env-vars-reference.md`](./env-vars-reference.md).

---

## What the server can and cannot see

All semantic comparison happens on your device:

```
+---------------------+                    +---------------------+
|   YOUR DEVICE       |                    |   SERVER            |
|                     |                    |                     |
| Plaintext facts     |  -- encrypted -->  | Encrypted blobs     |
| Embeddings          |                    | Blind indices       |
| Cosine similarity   |  <-- encrypted --  | Candidate lookup    |
| Dedup decisions     |                    |                     |
+---------------------+                    +---------------------+

The server does not receive:
  - Plaintext fact text
  - Plaintext embeddings
  - Similarity scores
```

The server participates only in two ways:

1. **Exact fingerprint dedup** -- The server checks HMAC-SHA256 content fingerprints. These are cryptographic hashes derived from the plaintext, but the server cannot reverse them to the content. They do show when two facts are identical. This catches exact duplicates without any decryption.

2. **Blind index search** -- When store-time dedup needs candidates to compare against, it queries the server using blind trapdoors (word tags and LSH bucket tags from the new fact). The server returns matching encrypted blobs. The word tags are unkeyed, so these lookups expose keywords, just as a normal search does: see [what the search tags reveal](../SECURITY.md#what-the-search-tags-reveal).

All semantic analysis -- embedding comparison, cosine similarity calculation, importance comparison, supersede/skip decisions -- happens client-side after decryption.

---

## FAQ / Troubleshooting

| Question | Answer |
|----------|--------|
| **How do I know dedup is working?** | Store-time dedup is invisible by design. If you store similar facts across sessions, you won't see duplicates in your export. To inspect your vault, export it from the [web vault](https://app.totalreclaw.xyz) (Settings). |
| **I see duplicates in my export** | They may be below the 0.85 similarity threshold (semantically distinct enough to keep). Or they were stored before store-time dedup was enabled. Ask your agent to forget the ones you do not want. |
| **Can dedup accidentally delete important memories?** | Store-time dedup never deletes -- it either supersedes (replaces with a better version) or skips (keeps the existing better version). Bulk consolidation is not available yet. |
| **Can I disable store-time dedup?** | Not in v1. The `TOTALRECLAW_STORE_DEDUP` env var was removed — dedup is always on. |
| **How does dedup work with the managed service?** | Candidates are fetched and compared on your device. Bulk consolidation is not available yet. |
| **What if embedding generation fails?** | The system fails open. The fact is stored normally without dedup. This is intentional -- losing a memory is worse than having a duplicate. |
| **Does importing trigger dedup?** | Yes. Imported memories go through exact fingerprint dedup (prevents identical re-imports) and store-time dedup (catches semantic overlaps with existing vault contents). |
| **Can I adjust the similarity thresholds?** | Not currently. The thresholds (0.85 store-time, 0.88 consolidation, 0.9 within-batch) were tuned on real-world memory data to balance recall and precision. Exposing them is on the roadmap. |

---

## Availability

| Layer | OpenClaw Plugin | MCP Server |
|-------|:---:|:---:|
| **Exact fingerprint** (Layer 1) | Yes | Yes |
| **Within-batch dedup** (Layer 2) | Yes | -- |
| **Store-time dedup** (Layer 3) | Yes | Yes |
| **Bulk consolidation** (Layer 4) | Not available yet | Not available yet |
| **LLM-guided classification** (Layer 5) | Yes | -- |

**Notes:**

- **Within-batch dedup** is specific to the OpenClaw plugin's extraction pipeline, which produces multiple facts in a single batch from one conversation turn. MCP stores facts individually via tool calls, so there is no "batch" to deduplicate within.
- **Bulk consolidation** (`totalreclaw_consolidate`) is not available yet: the managed service has no batch delete on chain, and self-hosted mode is not available yet ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). Store-time dedup supersession (tombstone old + store new) works.
- **LLM-guided classification** requires lifecycle hooks (extraction context). MCP has no hooks -- it relies on cosine-based dedup only.

### Layer 5: LLM-Guided Classification (OpenClaw)

The extraction prompt includes existing memories as context. The LLM classifies each extracted fact:

| Action | Meaning | What Happens |
|--------|---------|-------------|
| **ADD** | New fact, no conflict | Stored normally (cosine dedup still applies as safety net) |
| **UPDATE** | Refines or changes an existing fact | Old fact tombstoned, new version stored |
| **DELETE** | Contradicts an existing fact | Old fact tombstoned, nothing new stored |
| **NOOP** | Already captured or not worth storing | Skipped entirely |

This catches what cosine similarity cannot: contradictions ("prefers dark mode" → "switched to light mode") and semantic updates where the meaning changes but embeddings are dissimilar.

**Platform support:**

| Platform | LLM-Guided Dedup | When |
|----------|:---:|--------|
| OpenClaw | Yes | agent_end, before_compaction, before_reset hooks |
| MCP (Claude Desktop, Cursor) | No | No lifecycle hooks -- MCP relies on cosine dedup only |

### Two Complementary Dedup Approaches

TotalReclaw uses two complementary strategies that operate at different layers:

1. **Cosine-based dedup (storage layer)** -- A mathematical guard that runs on all platforms. Before any fact is stored, its embedding is compared against existing vault contents via cosine similarity. This catches near-duplicates (paraphrases, restatements) regardless of how the fact was produced.

2. **LLM-guided dedup (extraction layer)** -- OpenClaw. During extraction hooks, the LLM sees existing memories and classifies each new fact as ADD/UPDATE/DELETE/NOOP. This catches contradictions and semantic updates that cosine similarity misses (e.g., "prefers dark mode" → "switched to light mode" have low cosine similarity but are a clear UPDATE).

**In short: cosine catches paraphrases, LLM catches contradictions.** Neither alone is sufficient — together they cover the full spectrum of semantic overlap.

OpenClaw benefits from both layers; MCP relies on cosine-based dedup alone (which is sufficient for most workloads — contradictions require lifecycle hooks to detect).

---

*TotalReclaw beta v1.0-beta -- [totalreclaw.xyz](https://totalreclaw.xyz)*
