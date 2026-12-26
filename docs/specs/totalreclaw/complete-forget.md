# Complete forget

**Status:** Draft, not implemented. Launch blocker for privacy.
**Issue:** [#934](https://github.com/graphprotocol/totalreclaw/issues/934) (a forgotten fact survives).
**Depends on:** [#945](https://github.com/graphprotocol/totalreclaw/issues/945) (plugin ledger only).
**Scope:** managed service, on Hermes (`python/`), the OpenClaw plugin (`skill/plugin/`) and the MCP server (`mcp/`).
Code references are to `main` at `c577df7b`.

## 1. Problem

A forget tombstones one fact and reports success. The content can still be in an earlier session summary (Crystal), a fact with several topics, a copy, or a new note about the request that quotes it.

## 2. What each client does today

| | Hermes | Plugin | MCP |
|---|---|---|---|
| Forget one id | tool, `hermes/tools.py:806` | only the CLI `tr forget`, `cli/tr-cli.ts:442` | tool, `mcp/src/index.ts:1874` |
| Asks before forgetting a pinned memory | yes, needs a new user turn | **no** | yes, needs 5 seconds |
| Forget ledger | yes, `forget_guard.py:444` | no | no |
| Automatic writes checked against it | extraction, retry queue, new Crystals. **Not** imports | no | no |
| Writes Crystals | yes, also from imports (`imports/engine.py:1670`) | yes, `index.ts:4417`, `:4480` | yes, `totalreclaw_debrief`, `index.ts:1466` |

- Core `is_forget_request` (`forget_guard.rs:652`) catches neither note in #934.
- The plugin keeps a **digest**: an active encrypted row compiled from the user's facts (`index.ts:1197`) and injected at session start (`index.ts:3892`). A forget does not rebuild it, and export skips it. It also has a hot cache of 30 facts, in memory and on disk (`memory/hot-cache-wrapper.ts`).

## 3. The promise

`complete: true` means:

1. Among the active rows of this vault that the client could read just now, none contains the forgotten content, by the exact and word rules in section 6.
2. Every other row the forget changed is listed by id.
3. No pinned row was changed without the user's confirmation.

Anything else is `complete: false` with a reason. A note that only names the topic is fine ("User asked to delete a note about their diet"). If the target is itself a summary, `complete` covers only that summary.

Not covered: the same thing in other words ("vegetarian" / "avoids meat"), and the limits in section 10.

## 4. Forget, step by step

A forget reads the whole vault once, removes what is certain in **one atomic batch**, and shows the agent the rest. No LLM call. Input: one memory id, as today, plus `confirm_token`.

This is the forget tool. In Hermes, the removal that mirrors the host's built-in memory tool and the library call `client.forget()` stay single-row: they remove the named row, change nothing else and report no `complete`.

1. **Resolve** the payload id. Refuse another account's id, as today.
2. **Read all active rows:** `id`, `encryptedBlob`, `encryptedEmbedding`; 1,000 per page, ordered by `id`, next page by `id_gt`. Remove duplicates by payload id over all pages. Skip stub blobs before decryption (`isStubBlob`, `digest/digest-sync.ts`); they are not unreadable. Add recent writes (4.4).
   - If a page fails, change nothing: `reason: "reads_unavailable"`, with `retry_after` if the relay sent it. HTTP errors, network errors and GraphQL `errors` all count. Write a query function that throws on all three: the plugin's `gqlQuery` returns `null`, and MCP's throws only on HTTP errors.
3. **Find the target.** If it is not active but its text is in the ledger, go on with that text and no target tombstone. This continues an earlier forget. Otherwise return `{"deleted": false, "fact_id": "…", "error": "Memory not found"}` and write nothing. Active means listed by the vault read of step 2, or held by this process's recent writes (4.4); no other source counts, so that a view which misses rows cannot lead to a lone tombstone. An active target that cannot be decrypted or has no readable text: change nothing, `deleted: false`, `reason: "unreadable"`, and tell the user that this memory cannot be read here and was not removed.
4. **Pinned target:** ask first (4.5).
5. **Summary target** (core `row_kind`): the batch is the target and the digest. Go to step 8. No ledger entry, because a summary is not one statement.
6. **Ledger** (MCP: its in-memory list, section 5): add the entry before the write. Remember whether this call added it.
7. **Plan** with core `plan_forget_sweep` (6.2).
8. **Send the batch** (4.1), if it is not empty.
9. **Clear caches** (4.4) and return the result (4.3).

### 4.1 One batch, all or nothing

Order: target, digest, exact copies, then summaries, newest first by `created_at`. A summary is a pair, old row out and cleaned row in, or only "old row out" if nothing is left of it. A pair goes in whole or not at all.

Core sorts (it reads `created_at` from the blob) and applies the limits: 15 calls and 32,000 bytes. The first pair ignores the byte limit; otherwise a long summary could never be cleaned. What does not fit goes to `remaining`, and a second forget of the same id continues.

Send it as one `executeBatch`; the account reverts all calls if one fails. **Never split it:**

| Client | Use |
|---|---|
| Hermes | `build_and_send_userop_batch` (`userop.py:2115`). Not `remember_batch`, which groups and halves. |
| Plugin | A new export in `subgraph-store.ts`: `submitFactBatchOnChain` without `groupAndStoreAdaptive`, which halves on `-32500`. Keep the sender lock and the DataEdge retry. |
| MCP | `submitBatchForState` (`index.ts:501`). It never splits. |

| Outcome | Next |
|---|---|
| Certainly not written: the relay or bundler answered with an error, or the operation reverted | Send the target tombstone alone, once. The rest of the plan, digest and copies too, goes to `remaining`; a second forget tries it again. If the batch was only the target, or had no target, send nothing more. |
| Unknown: timeout, lost connection, no receipt (plugin: `success: false` with an empty `txHash`) | Send nothing more: `write_unknown`. |

MCP decides with `submitOutcome` (`mcp/src/forget/submit-outcome.ts`). Refused: a JSON-RPC error, an HTTP 4xx except 408, an error marked as not sent, or a receipt that shows a revert. All else is unknown, also HTTP 408 and 5xx, and any error after the bundler accepted the operation.

Every call uses one unit of the monthly allowance, tombstones too ([recrystallize-backfill.md §5](recrystallize-backfill.md)). The relay refuses a batch whole when it does not fit ([client-consistency.md](client-consistency.md)).

### 4.2 Session summaries are cleaned

| Kept | Changed |
|---|---|
| `type`, `source`, `scope`, `volatility`, `importance`, `confidence`, `created_at`, the outer timestamp, `expires_at`, `agent_name`, `embedding_model_id`, `schema_version`, other metadata | `id` (new), `superseded_by` (old id), the parts of `text`, `reasoning`, `entities` and metadata that hit; search tags, fingerprint and embedding (if the old row had one) from the new text |

The blob keeps its `created_at` unchanged, and the outer timestamp is the old row's public `createdAt` from the subgraph, not the value in the blob: the two dates can differ, and the outer one is public forever. The client reads `createdAt` with each row.

This table is the requirement. Core `clean_summary` edits the decrypted JSON and keeps all other keys. The client sets `id` and `superseded_by` and encrypts that JSON. Do not rebuild it with an existing helper, because none keeps every field: MCP `buildV1ClaimBlob` drops `embedding_model_id` (and retype writes an empty fingerprint), the plugin's drops `metadata` and `agent_name`, and Hermes `build_canonical_claim_v1` drops `embedding_model_id` and takes `agent_name` from the environment.

### 4.3 Result

```json
{
  "deleted": true, "fact_id": "…", "complete": false, "reason": "remaining",
  "also_removed": ["id"],
  "rewritten": [{"id": "…", "new_id": "…", "dropped": ["…"]}, {"id": "…", "new_id": null, "dropped": ["…"]}],
  "remaining": [{"id": "…", "text": "…", "kind": "fact", "pinned": false}],
  "remaining_count": 1,
  "similar": [{"id": "…", "text": "…"}],
  "unreadable": 0, "writes_used": 4,
  "user_note": "…", "next_step": "…"
}
```

- MCP keeps `deleted_count` and `fact_ids` instead of `deleted` and `fact_id`. `partial`, `was_pinned` and `tx_hash` stay as today, except in Hermes: its forget returns no `tx_hash`, and `partial: true` means that the target is not yet shown as inactive.
- A repeated forget with nothing left to write: `deleted: true`, `writes_used: 0`, `complete` from the plan.
- `dropped` lists the sentences, list items and names removed from a summary. The tool gives them to the agent with: "These sentences were removed from session summaries. If one holds something else that is still true, save it again."
- A summary that is removed whole is not silent either. The plan lists it in `emptied`, and the result shows it as an item of `rewritten` with `new_id: null`, with the same sentence for the agent.
- `complete` needs `remaining` and `unreadable` empty, and `weak_target` false. A row that the client could not read counts as unreadable.
- Text appears only in `dropped`, `remaining` (at most 20 rows; a digest has no text) and `similar`. **No fact text in logs** on the forget and guard paths, including `lifecycle.py:1543`.

`reason` is the first that applies. `user_note` comes from core:

| `reason` | When | `deleted` | `user_note` |
|---|---|---|---|
| `reads_unavailable` | a page failed | false | Nothing was removed. |
| `write_unknown` | 4.1 | false | I could not confirm the removal. Ask me again in a minute. |
| `quota` | batch refused for the allowance | true if the target is gone | true: Removed, but some other memories may also mention it. false: Nothing was removed. |
| `write_failed` | batch refused or reverted for another cause | same | same |
| `unreadable` | a row could not be read, or `weak_target` | true; false if the target itself cannot be read | true: Removed, but some memories could not be checked. false: this memory cannot be read here and was not removed. |
| `remaining` | rows are left in `remaining`, also a summary that only may speak of the fact (6.2) | true | Removed, but some other memories may also mention it. |
| `ledger` | the ledger could not be written | true | Removed, but it could come back from a later conversation. |
| none (complete) | | true | Removed from your memories. |

When `deleted` is true, add: **"An encrypted copy stays on the public blockchain, and some of its words may still be recoverable."** This stays true after keyed tags, because old tags stay on chain. See `docs/SECURITY.md` in [#948](https://github.com/graphprotocol/totalreclaw/pull/948).

`next_step` is for the agent, also from core:

- always: "Tell the user `user_note`. Do not save a note about this request, and do not repeat what was removed." The tool description says this too.
- `remaining`: "Read each memory in `remaining`. One can be about something else: leave that one as it is. If one says the same thing, forget it. If it also holds other things, save it again without that part, with replaces. Ask the user if you are not sure. Forget the same id again after that: it may remove more, and can list others. Stop when it removes nothing and lists nothing that says the same thing, even if `complete` is still false."
- `similar`: "Read `similar`. If one says the same thing in other words, forget it."
- summary target: "Only this summary was removed. Facts from that session are still stored."

### 4.4 Races and caches

- **Digest:** usable only if its `compiled_at` (the start of the compile, as today) is later than the ledger file's modification time. An unusable digest is not injected and not stored; recompile it, at most once per ledger change. The compile leaves out rows for which core `row_hits` is true, because the subgraph can still list a removed row.
- **Recent writes:** Hermes: `ledger_for(client)`; keep the plaintext blob in each entry, and record Crystals too. MCP: add `entries(owner)` to `RecentWrites`; its rows get no cosine. Plugin: a new in-memory list of the blobs stored in the last 15 minutes. A write of unknown fate (it was sent, or the send was cancelled, and no answer came) is kept like a stored one: the forget sweeps it, but it is never proof for `complete`. Entries expire after 15 minutes. Hermes must keep one longer, as long as `userop.py` can still send it again (`_pending`, `_stale`): else the forget does not know it, says `complete: true`, and the write is sent again after it.
- **Rewrites during a forget** (pin, unpin, retype, set_scope): the forget marks the target before it reads the vault and the other ids before it removes them, and clears the marks in a `finally` block, also when it fails. A rewrite registers its new row as a pending write, then writes nothing if its old id is marked or was removed, or if the old row holds what is on the forget list. It says "This memory was forgotten or replaced. Nothing was changed." After its batch the forget checks the writes that appeared since its read, and lists a copy of a removed row, or a row for which `rows_hits` is true, in `remaining`. No second vault read.
- **Every write** registers its rows before its first send. The forget stops the ones that hold the content and were not sent, also a second send of a lost one. One that was sent with no known result is listed in `remaining`, and the result is `complete: false`, `write_unknown`.
- **One forget at a time** per account in a process.
- **Target unknown here:** an id that was already removed answers "Memory not found" and writes nothing.
- **What counts as "not written":** only a refusal before any send, a reverted or dropped batch, and a quota refusal with nothing in flight. Everything else is `write_unknown`.
- **Rows only this process knows** (written, not yet listed) are asked for by id, active or not. If that read fails they are not rewritten and `complete` is false.
- **A cleaned summary with an unknown result:** nothing more is sent (`deleted: false`, `write_unknown`, 4.1). While that result stays unknown, a repeated forget neither removes nor rewrites the old summary: it lists it and sends the rest (`deleted: true`, `write_unknown`). A later forget accepts a stored copy only when it names the old row in `superseded_by`, has the same `session_id` and is not itself removed.
- **A summary target** takes its finished copies (`superseded_by`) with it; a pinned copy stays and is listed. A pending copy that was not sent is stopped and not listed; one that was sent is listed.
- **A cleaned summary** loses every fact on the forget list, not only the one being forgotten now. A summary that an earlier forget could not clean is cleaned by the next forget that rewrites it.
- **Index:** Hermes and MCP wait only until the target is shown as inactive (`partial: true` if not). They do not wait for copies and cleaned summaries, so a second forget inside the index delay can send some tombstones again.
- **Hermes:** call `.forget(id)` for each removed id on `ledger_for(client)` and `view_cache_for(client)`. Never clear the first: it hides removed rows that the subgraph still lists.
- **MCP:** call `invalidateMemoryContextCache()`.
- **Plugin hot cache:** add `clear()`, which empties memory, deletes the file and resets `lastSearchTimestamp` and `lastQueryEmbedding` (`index.ts:318`). `tr forget` runs in another process: it deletes the file, and the gateway clears its cache when the ledger generation (5.1) has changed.
- **Ledger entry after `deleted: false`:** remove it if this call added it, except for `write_unknown`.

### 4.5 Plugin: `memory_forget`

A new agent tool with `memory_id` (alias `fact_id`) and `confirm_token`, like the curation tools (`memory/native-memory.ts:261`). Add it to `contracts.tools` in `openclaw.plugin.json`, `GATED_TOOL_NAMES` (`memory/tool-gating.ts:46`) and SKILL.md.

- The steps live in `memory/forget-op.ts` with injected I/O, like `curation-op.ts`. `tr forget` calls the same function. For a pinned memory it changes nothing and says to use the tool.
- Pinned confirmation: category `pinned_forget` in `memory/pin-confirm.ts`. Bind all its tokens to a user turn: count `before_agent_start` calls, and accept a token only if the count went up since it was issued. Known gap: the count is per process, so another conversation also raises it.

MCP cannot see user turns, so its 5-second rule stays (already in Known Gaps).

## 5. New writes must not bring it back

Core `check_forgotten_write` decides for every path. It returns nothing, or a decision and the id of the matching ledger entry (none for `request`):

| Decision | Meaning | Automatic write | Explicit save by the agent |
|---|---|---|---|
| `request` | `is_forget_request` | drop | refuse: `stored: false`, `skipped: "forget_note"` |
| `note` | a note that quotes the content, or removal wording about forgotten content (6.1) | drop | ask the user: the `restates_forgotten` confirmation. If confirmed, store and **keep** the ledger entry |
| `restates` | `match_forgotten` | drop | the same confirmation. If confirmed, store and release the entry, as Hermes does today |

The `reasoning` of a memory is stored with it, so it is checked too: an automatic write drops a forgotten reason and keeps the fact; an explicit save asks. The question names what a yes releases (`restates: [{fact_id, text}]`): only entries that the text, or a line or sentence of it, restates; at most 3, else only the one found. A note releases nothing. A mention alone blocks nothing: "User works near the vet school" is a new fact. New Crystals first go through `clean_summary`. Every writer checks again just before it submits, and drops what hits, Crystals too, without a second cleaning.

| Client | Paths to guard |
|---|---|
| Hermes | Extraction, before `remember_batch` (`lifecycle.py:1492`). Retry queue (`:2474`); a queued item that is already on chain is tombstoned only when the decision is `restates`, the standard that would have dropped it before the write. For `request` and `note` the stored row stays, and the next forget lists it. Session Crystal (`:2769`). Import facts and Crystals (`imports/engine.py`, batch and single path). Mirror (`hermes/tools.py:663`). Explicit remember: no `_release_forgotten` (`tools.py:346`) after a `note`. Recrystallize, facts and new Crystals (`crystals/recrystallize.py`): automatic writes. A session with a fact that hits is stopped: nothing of it is written or tombstoned. Its old summaries are kept as they are: no summary goes before its replacement exists, and a forget cleans old Crystals on its own. The run goes on with the other sessions, and the end report (also of the dry run) lists each stopped session with the reason and the fact ids, no text, and says that the user can forget or keep that fact and run the tool again. The import tools' bookkeeping memory (`hermes/import_tools.py`): an automatic write. `_release_forgotten` runs only for a real explicit remember, never for an internal caller (`_skip_confirm` or `_from_mirror`). `replaces`: the same rule; if the check refuses or asks, the old memory stays. pin, unpin, retype and set_scope are not guarded and never release an entry; a row retyped while a forget runs must not give `complete: true`. The present embedding and judge checks stay. |
| Plugin | `storeExtractedFacts` (`index.ts:1582`): extraction, poller, imports, Crystals. It keeps the plaintext until the submit. `gateExplicitSave` (`memory/explicit-gate.ts:58`), before the `force` and duplicate logic; when it approves, `native-store.ts:111` passes a new option `forgetChecked: true` and the sink skips its check. `tr remember` (`tr-cli.ts:356`): no embedding, so the word check only; refuse all three decisions. |
| MCP | `remember`, both `totalreclaw_debrief` branches (`index.ts:1458`) and the poller, against a list of what this process forgot. In memory only: after a restart only `request` works. Known gap. |

### 5.1 Ledger file (Hermes and plugin)

Both use `~/.totalreclaw/forget-ledger-<eoa>.sealed`, with the EOA in lowercase, so clients on one machine share it. The older name `forgotten-<eoa>.enc` is only imported, then removed. The plugin derives the EOA once at start, as in `subgraph-store.ts:794`.

- **Key and format come from #945:** core `sealLocalFile`, role `forget-ledger`. The plugin uses the same names, format and lock, and never ships the old format.
- **Lock:** around read, change and write. Write a temporary file with a unique name, then rename. Hermes takes `flock` on `<name>.lock`. Node has no `flock`, so the plugin takes its own sentinel `<name>.node-lock`, and reads the file again right before the rename: when it changed since the first read, it merges and saves again.
  Known limit: the two locks do not exclude each other. A save by Hermes in the instant between that last read and the rename is lost, and so is a plugin save that lands between Hermes's read and rename.
- **Generation:** modification time in milliseconds, file size, and a counter that this process raises on each own write.
- **500 entries:** today the oldest is lost silently. Instead, entries beyond the newest 500 lose only their embedding. No expiry.
- **Unreadable file:** never overwrite it, and never treat it as empty. It is renamed to `<name>.unreadable-<hash>` (a file from a newer version is left as it is). The ledger's `unreadable` is then true, also after a restart, and `record()` returns false when it could not write. Store as usual, so that a damaged ledger does not stop all saving. A forget checks both: it returns `reason: "ledger"` and never `complete: true`.
- In the plugin, file access stays in a module without network code (scanner rule).

## 6. Core (`rust/totalreclaw-core`)

Pure functions with WASM and PyO3 bindings, JSON in and out, like `match_forgotten_json`. The three clients raise their core pin. No Python fallback.

### 6.1 In `forget_guard.rs`

**`mentions_forgotten(text, entries) -> Option<id>`.** Let `A` be `guard_tokens(entry)` and `B` be `guard_tokens(text)`. They *overlap* when `A` is not empty and (`A ⊆ B`, or `|A ∩ B| >= 2` and `2·|A ∩ B| >= |A|`).

For this test only, words are folded: `-ies`, `-ied`, `-ie` and a final `y` become `i`; else a plural `s` goes first, then `ing` or `ed` (`-eed` stays), then a final `e`, then half of a double end consonant. A step applies only if at least 3 letters with a vowel stay. A token with a digit is not folded. Two folded words still do not meet when one is the other plus `e` ("car" / "cares"), when one ends on `ie` or `i` and the other on `y` ("julie" / "july"), or when one ends on `-ings` and the other not on `-ing` or `-ings`. One word counts once per side. `adds_relation_word`, `match_forgotten` and the other functions use the words as they are.

- Overlap and not `adds_relation_word(A, B)`: a mention.
- Overlap and a new relation word: a mention only if one clause from `candidate_clauses` overlaps with `A` and adds no relation word itself. Ignore the clause's word count.

**A hit** = `mentions_forgotten`, or equal `normalize_fact_text` (`write_gate.rs:105`).

**`is_forgotten_note(text, entries) -> bool`.** One unit of the text is a mention and matches both, ignoring case:

```
\b(?:forget(?:s|ting)?|forgot|forgotten|delete[ds]?|deleting|deletion|remove[ds]?|removing|removal|erase[ds]?|erasing|erasure|purge[ds]?|purging|wipe[ds]?|wiping)\b
\b(?:memory|memories|facts?|remembered|vault|stored information)\b
```

"Drop", "clear" and "note" have other uses, so they count only when the memory or the note is what is removed. Each of these is enough next to the mention:

- drop or clear + the / that / their ... + at most two words + memory or fact, not followed by another noun ("cleared the vasectomy memory");
- a removal verb + the / that / their ... + "note about" ("drop the note about being bankrupt");
- "the memory / fact / note (about ...) was deleted, dropped, cleared ...".

So "cleared the memory card of the camera", "has a clear memory of the trip" and "dropped a note about the dog at the vet" stay facts.

**`is_forget_request`.** The pattern "asked / wants ... removal, deletion or erasure of" counts only when the same sentence has a memory word (memory, record, entry or fact, also in the plural; vault, remembered, "stored information", "stored in memory"). "Data", "information" and "stored" alone are not memory words: "User requested deletion of their Facebook data", "User wants removal of the asbestos roof" and "… removal of the stored procedure that leaks connections" are facts. Two more forms are requests: "wiping" or "purging" something from memory, and "no longer wants the … memory kept" (one named memory: "doesn't want sad memories kept alive" is a fact). A note that names only the topic of a longer forgotten fact is not found: "drop the note about their bankruptcy" after "User filed for bankruptcy in 2019".

**`split_units(text)`.** The sentence splitter of `check_units` (`forget_guard.py:328`), without its 4-unit limit, and with three changes: a line break ends a unit and a clause; closing quotes, brackets, `*`, `_` or a backtick may stand between `. ! ? ;` and the space; a list marker at the start of a line stays with its unit; `。 ！ ？` end a unit with no space needed. Units without a content token are kept.

**`check_forgotten_write(text, embedding, entries)`.** Order: `request`, `note`, `restates`. Check the whole text, then each unit. A unit with the removal pattern that mentions a forgotten entry is a `note`, with or without a memory word. The entries are prepared once per call.

`is_forgotten_note` and `is_forget_request` are for the write check only. The sweep does not use them.

### 6.2 New `forget_sweep.rs`

```rust
pub struct SweepRow { pub id: String, pub blob: String, pub cosine: Option<f64> }
pub struct SweepPlan {
    pub tombstone: Vec<String>,          // target, digest, exact copies, emptied summaries
    pub rewrite: Vec<SummaryRewrite>,    // id, blob, dropped: Vec<String>
    pub emptied: Vec<EmptiedSummary>,    // id, dropped: summaries removed whole, also in tombstone
    pub remaining: Vec<RemainingRow>,    // id, text, kind, pinned; also summaries that may speak of the fact
    pub similar: Vec<RemainingRow>,
    pub unreadable: Vec<String>,         // rows with a part that was not checked
    pub weak_target: bool,               // the target has no content word
}
pub fn plan_forget_sweep(target: &ForgottenEntry, target_active: bool, rows: &[SweepRow]) -> Result<SweepPlan, String>; // error: target without text
pub fn row_kind(blob: &str) -> RowKind;  // Digest, Summary, Fact
pub fn row_hits(blob: &str, entries: &[ForgottenEntry]) -> bool;
pub fn rows_hits(rows: &[SweepRow], entries: &[ForgottenEntry]) -> Vec<String>; // entries prepared once
pub fn clean_summary(blob: &str, entries: &[ForgottenEntry]) -> Option<CleanedSummary>; // blob, dropped
pub fn forget_user_note(deleted: bool, reason: Option<&str>) -> String;
pub fn forget_next_step(has_remaining: bool, has_similar: bool, is_summary: bool) -> String;
```

`blob` is the decrypted JSON. `cosine` is to the target, from `cosineSimilarity`.

**Size per call:** 620 bytes. A cleaned row adds its JSON bytes, 68 per search tag of its text and entities, and always 6,060 for the embedding (`operations.py:483-490`), since core does not know whether there is one. An estimate is enough: the real limit is about 85,000.

**Kinds.** Digest: category `dig`. Summary: `metadata.subtype == "session_crystal"` with any source, or type `summary` with source `derived` or `assistant`. All else is a Fact. Pinned: `pin_status == "pinned"` or `st == "p"` in the raw JSON.

**Texts checked.** Every string at any depth, except ids (`id`, `session_id`, `source_message_ids`, `superseded_by`, `supersedes`), fixed codes, dates and the model id at the top level, `metadata.subtype` and the entity `type`. So entity `role`, `agent_name`, `import_source`, unknown keys and nested values are checked. Each string is checked whole. In a Summary, each unit is checked too.

**A string hits** when it is a hit (6.1), or one of its units equals (`normalize_fact_text`) a unit, with a content word, of the forgotten text. **Vetoed:** the words would overlap, and only a relation word prevents the mention ("User and their wife moved to Lisbon").

**Unreadable:** a blob that is not a JSON object, a missing or non-string `text`, a string that cannot be decoded, or nesting deeper than 32. Such a row is listed in `unreadable`, unless the plan removes it. A part nobody could read that goes with an emptied summary is accepted: the summary is removed whole.

**One id, two contents.** The id is listed in `unreadable` and the row is not removed or rewritten. A digest is removed only if all rows of that id are digests.

**Not checked:** the names of metadata keys, numbers, fixed codes, and values under id keys.

**Parts of a longer target.** When the forgotten text has more than one sentence unit, each unit with a content word is also compared on its own, with the mention test. A row that only a relation word keeps from that test counts too ("User told their brother about the bipolar disorder"), as it does for a target of one sentence. A row that hits this way only goes to `remaining`: a fact, a summary (not changed), and a cleaned summary that still hits this way stays as it was. Nothing is removed or cleaned by this comparison, and `row_hits` / `rows_hits` do not use it.

**`weak_target`** is true when a unit of the target has no content word ("User is 36."), or has letters of a script without spaces between words (Han, Hiragana, Katakana, Thai, Lao, Khmer, Burmese).

First match wins. The target is skipped; if it is still in `rows`, it is removed even when `target_active` is false. What does not fit in the batch becomes `remaining`.

| Row | Condition | Result |
|---|---|---|
| Digest | always | remove |
| Summary | no hit, not vetoed, no part | nothing, or `remaining` if it may speak of the fact (below) |
| Summary | hit | clean. The title was the fact: cleaned, and in `remaining` too (below). Pinned, or nothing to remove, or the cleaned text still hits or is vetoed: remaining, not changed |
| Summary | vetoed only, or a hit on one part only | remaining |
| Fact | exact copy (text equal by `normalize_fact_text`), not pinned, readable in every field, and no other content that says something else: every other string (reasoning, entity role, metadata text; not entity names) equals the forgotten text or one of its sentences by `normalize_fact_text`. The writer's name (`agent_name`, `import_source`, at the top level or in `metadata`) and the v0 codes `sa`, `sc`, `sup`, `sby`, `vf` are not other content | remove |
| Fact | any other hit, a hit on one part of the target, a pinned copy, a copy that also says something else, vetoed, or the `paraphrase` rule of `match_forgotten` (it needs only the cosine) | remaining |
| Fact | cosine >= 0.63, best 3 | similar |

**A summary that may speak of the fact.** Forgotten "User is allergic to peanuts", and a summary says "safe for their peanut allergy": no hit, but `complete: true` would be wrong. Such a summary is listed in `remaining` and never changed for this reason. It counts when one of these is true:

- its cosine is at least 0.63;
- its `text` has a *telling word* of the fact and its cosine is at least 0.55;
- a telling word is in another field (a topic, an open thread), or there is no cosine, and at most 3 summaries (2% in a vault with more than 150) have that word like this. The writer's name (`agent_name`, `import_source`) does not count, and neither do cleaned summaries.

Telling words are the names in the fact (words with a capital letter), and every word of a fact with at most two words. Relation words, numbers, weekdays and months are not. At most 3 summaries are listed, a cleaned one first, then the closest. A cleaned summary is tested too, without its old cosine, and any telling word is enough. It is then in `rewrite` and, with the cleaned text, in `remaining`. The client lists it once: under its new id, or with its old text when the rewrite was not written. A cleaned copy is not listed while the row it replaced is still in `rows`.

**A summary that lost its title** (its `text` was only the forgotten fact, see `clean_summary`) is always listed in `remaining`, with the cleaned text, and does not count as one of the 3. The rest is probably about the fact too, in words that no rule knows: "HIV diagnosis and treatment", then "The user takes antiretroviral drugs every day." So the forget that cleans it is not complete.

A repeat of a forget (`target_active` false) lists it too, within the limit of 3: a summary that replaced another row (`superseded_by`) and whose `text` is the first sentence with a content word of its own `metadata.session_summary`. The summary does not say which fact its title was, so a repeat for another fact can list it as well. A first forget does not list it for this reason.

Measured on an invented vault of 115 facts and 150 summaries with real embeddings, forgetting each fact once: 23 of 29 summaries about the fact are cleaned or listed (11 without this rule), and 15 forgets list one or more unrelated summaries (3 without it). The same vault was used to choose the limits. The share grows with the number of summaries: 2% of forgets in a vault of 30 memories, 5% at 100, 9% at 200.

**`clean_summary`.** Drop units, list items and entities that hit. `dropped` lists them. In a summary with a hit, also drop list items and entity names whose content words (at least one) are all in the forgotten fact, compared as in the mention test. Remove empty keys. If `text` is empty, the first sentence with a content word that is left in `metadata.session_summary` becomes the text: an imported summary has its title in `text`, and a hit on the title must not remove the session. If there is none, return `None`. A summary with a blank or missing `text`, or with a field that cannot be read, is returned unchanged, so it stays in `remaining` and `unreadable`. `agent_name` and `import_source` are never dropped; a hitting entity role is removed and the entity stays; a list item is also checked as a whole.

**`emptied`.** For each summary that `clean_summary` returns `None` for and that fits in the batch, `dropped` lists the sentence units of `text` and `reasoning`, the entity names, and the metadata strings and list items that `clean_summary` handles (not `agent_name`, `import_source` or other codes). Memory content: `Debug` never prints it. The result can still hit as a whole, so a writer checks it with `row_hits` before storing.

### 6.3 Vectors

Add `mention_cases`, `note_cases`, `unit_cases` and `write_cases` to `tests/parity/fixtures/forget-guard-v1.json`, and a new `forget-sweep-v1.json`. Rust, PyO3 and WASM read the same files. Values from a throwaway script on the present Python tokenizer:

| Forgotten | Text | mention | note | request |
|---|---|---|---|---|
| User wants to get a scuba diving certification | User explicitly requested that memories about wanting a scuba diving certification be permanently deleted and never stored again. | yes | yes | no |
| same | The session covered scuba certification planning and a trip budget. | yes | no | no |
| User has no dietary restrictions | Previous 'no dietary restrictions' fact was deleted at user request; do not assume anything about their diet. | yes | yes | no |
| same | User asked to delete a note about their diet. | no | no | no |
| User is vegetarian | User's sister is vegetarian | no | no | no |
| same | User is vegetarian and their sister visits in May | yes | no | no |
| same | User is not vegetarian | yes | no | no |
| User works as a vet assistant | User asked to forget that they work as a vet assistant | yes | no | yes |
| same | User works near the vet school | yes | no | no |

Sweep vectors: "User is not vegetarian" and "User has 4 kids" (forgotten: 3 kids) go to remaining; a copy that differs only in the final full stop; a pinned copy; a hit only in `topics_discussed`, or in a file path; an imported Crystal whose title hits; an emptied Crystal, with its `emptied` list; a summary without a readable `text` that hits elsewhere (remaining and unreadable); one sentence of a longer target with something added (remaining); a summary with a copied and a changed sentence (stays whole, remaining); one id with two contents; a copy that also says something else; a target in a script without word spaces; a relation word left after cleaning; "User requested deletion of the scuba diving certification plan" (note); 8 Crystals; 20 copies; one Crystal over 32,000 bytes; a digest; a target without tokens ("User is 36"); summaries that may speak of the fact, with and without a cosine, cleaned, and more than 3; an imported summary that loses its title, also next to 3 others, and on a repeat.

Only an exact copy is removed. Forgotten "User lives in Lisbon": "… and wants removal of the asbestos roof before June", "… and removed the memory foam mattress" and "User wants to forget their ex who lives in Lisbon …" all go to remaining, and so does an old forget note. A summary copy of a three-sentence target loses all three; a summary that hits only as a whole goes to remaining. "User is allergic to peanuts like their son" goes to remaining. "User bought basil and mint" shares 2 of 5 words with the forgotten fact and is no mention.

## 7. Tests

Each rule in sections 4 and 5 gets a unit test per client, with fake I/O. Do not miss:

1. the batch is one operation, also after a `-32500` answer; a refused batch gives one more, with the target alone; an unknown outcome gives none;
2. a cleaned Crystal keeps every field in 4.2;
3. the fact does not come back through a running extraction, a queued retry, a digest compile or an old digest;
4. a confirmed note is stored and the ledger entry stays.

**Staging E2E,** one per client, on `https://api-staging.totalreclaw.xyz` with `X-TotalReclaw-Test: true` and a phrase made in memory. Check by decrypting **all active rows**, digest included, and count the unreadable ones. Write the copy and the Crystal with the library store function, because the write gate stops copies.

1. Store a scuba fact, a copy, a birdwatching fact, a fact with birdwatching and two other topics, an unrelated fact, and a Crystal that names scuba in one sentence and in `topics_discussed`. Plugin: compile a digest.
2. Forget scuba: `complete: true`, copy gone, Crystal cleaned, unrelated fact unchanged.
3. Save the two notes from #934: the tool asks, nothing is stored.
4. Forget birdwatching: `complete: false`, the mixed fact is in `remaining`. Save it again without birdwatching, with `replaces`. Forget the same id again: `complete: true`.
5. New session, ask about scuba: neither the recalled context nor the digest has it.

Steps 2 to 4 prove the QA invariant "forgotten fact not in vault", step 5 "forgotten fact not in chat". The simulated-user QA ([#920](https://github.com/graphprotocol/totalreclaw/issues/920)) must then pass both.

## 8. Changed facts

A changed fact that keeps its old value is a separate problem: see the [design on #946](https://github.com/graphprotocol/totalreclaw/issues/946#issuecomment-7949959441).

## 9. PRs

1. Core: section 6, bindings, vectors.
2. Write guards and ledger (section 5), per client. Needs PR 1 in a core release candidate, and #945 for the plugin.
3. Forget (section 4), per client.
4. Staging E2E (section 7).

All four block the launch. Each PR updates its changelog and the CLAUDE.md matrix or Known Gaps. PR 3 updates "Forget a memory" in `docs/guides/memory-types-guide.md`.

Rules for every client (core cannot enforce them), for PRs 2 to 4:

1. Give payload ids only, for the target and the rows.
2. `complete` needs `remaining` and `unreadable` empty, `weak_target` false and every row read. Call `forget_user_note(true, None)` only then.
3. Core does not check whether the target is pinned: ask first.
4. Never call `plan_forget_sweep` with a summary as target; check `row_kind` first.
5. Never pass ciphertext or a failed decryption as `blob`: count it as unreadable.
6. An error from a core function stops the forget or gives `complete: false`. On the write path, decide whether it means store or refuse.
7. The first summary pair ignores the byte limit. If the relay refuses that batch, send the target alone.
8. Repeated forgets finish; the user sees that other memories may also mention it until then.
9. Show the agent `dropped` for `rewrite` and for `emptied`; an emptied summary is a `rewritten` item with `new_id: null`.
10. Call `rows_hits` with at most 200 rows at a time.

Not covered: the vault app's delete, which still removes one row.

## 10. Limits to state in the guide

- The chain keeps the encrypted copy and its search tags.
- The current chat, the host's transcripts and its memory files (`USER.md`, `MEMORY.md`) are outside the vault.
- Another device that is running can write the content again. The ledger is local. Two processes on one machine: a write whose last check ran just before `tr forget` started can still land after it. The next forget finds it.
- The rules compare words of 3 or more letters. Similar words can match by mistake ("new" / "news"), and a short fact with one common word gives false alarms. A tag with only some of a fact's words stays in a summary that has no other hit; the summary is listed only if it may speak of the fact (6.2). A summary that says the fact in other words, with a low cosine, is not listed ("all without meat" after "User is vegetarian"). The folding, the relation words and the note rule are English only.
- **A listed summary can be about something else, and this grows with the vault.** On the measured vault (6.2), 13% of forgets (15 of 115, at 265 memories) list at least one unrelated summary; smaller vaults gave 2% (30 memories), 5% (100) and 9% (200). Larger vaults were not measured. This is accepted: at most 3 are listed, nothing is changed, and the agent asks. So the texts say that a memory "may also mention it", never that the fact is still stored. In the same test 6 of 29 summaries about the fact were not found.
- A forget takes longer in a very large vault. CPU time in core: 1.5 s for 10,000 memories with 1,000 summaries (1.3 s without the rules for a summary that may speak of the fact), 6.8 s for 10,000 summaries (4.8 s without).
- In a script without spaces between words, a fact inside a longer sentence is not found. A forget of such a fact is never reported as complete.
- One long sentence that holds two statements is not split, so a row with only one of them and new words can stay unlisted.
- Content that exists only inside a fact with several topics cannot be forgotten by id. The agent saves that fact again without it, with `replaces`: no ledger entry, no sweep, no `complete`.
- After a summary is forgotten, OpenClaw can still use the old digest for a short time, until the subgraph has indexed the removal.

- "skied", "skiing" and "skis" meet "sky" (a false match, which can drop a sentence from a summary). Some forms of a word do not meet: "agreed" and "agrees" or "agree", "meet" and "meetings".
- A sentence with initials is not split at their full stops, so more text can go from a summary; what went is in `dropped`.
- A summary with half an emoji (a lone surrogate) cannot be read: it is never rewritten.
- A summary save that a forget stops before it leaves is dropped whole, not cleaned. A summary with a sentence like "User asked to forget the meeting on Friday" is not stored at all.
- A forget that fails can still stop a waiting write that holds the content; anything else in that fact is then not stored. Hermes names it in `not_stored`.
- Without the embedding model a cleaned summary loses its vector, so recall finds it less well.
- With more than about 30 digest rows the batch of a summary forget is refused. There is normally one.
- MCP checks `reasoning` with the core word rules only. A receipt that is read late can clear a removal mark, so a pin of a removed row other than the target can copy it until the index catches up.

## 11. Self-hosted mode

It does not work today ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)), so `memory_forget` and the sweep return an error there. If it returns: MCP's `query` forget deletes up to 50 matches without asking (`mcp/src/tools/forget.ts:92`) and must only list them; the server only marks the row inactive (`server/src/db/database.py:601`), so `user_note` needs another second sentence; and the sweep needs an endpoint that lists all rows.

## 12. Decisions that change what users see

I recommend "yes" for D1 to D8.

- **D1:** A forget can say "some other memories may also mention it" and need a second step.
- **D2:** Session summaries are cleaned automatically.
- **D3:** A forget can use up to 15 units of the allowance; the result says how many.
- **D4:** The user always hears that an encrypted copy stays on the blockchain and that words may be recoverable.
- **D5:** While reads are paused, nothing is removed and the user can retry.
- **D6:** OpenClaw gets `memory_forget`, with confirmation for pinned memories.
- **D7:** A pure "user asked to forget X" note is refused; a note that quotes the content needs the user's yes.
- **D8:** One unreadable row makes every forget "not fully checked" (QA counts them).
- **D10:** A user whose monthly allowance is used up cannot forget anything, because the relay counts deletions. [#963](https://github.com/graphprotocol/totalreclaw/issues/963) lists the options. I recommend that deletions do not count. This spec works without a change there.
