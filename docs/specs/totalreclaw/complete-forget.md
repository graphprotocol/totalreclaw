# Complete forget

**Status:** Draft, not implemented. Launch blocker for privacy.
**Issues:** [#934](https://github.com/graphprotocol/totalreclaw/issues/934) (a forgotten fact survives), [#946](https://github.com/graphprotocol/totalreclaw/issues/946) (a changed fact keeps the old value, section 8).
**Depends on:** [#945](https://github.com/graphprotocol/totalreclaw/issues/945) (plugin ledger only), [#930](https://github.com/graphprotocol/totalreclaw/issues/930) (section 8 only).
**Scope:** managed service, on Hermes (`python/`), the OpenClaw plugin (`skill/plugin/`) and the MCP server (`mcp/`). Self-hosted: section 11.
Code references are to `main` at `c577df7b`.

## 1. Problem

A user asks to forget something. The client tombstones that one fact and reports success. The content is still in the vault: in an earlier session summary (Crystal), in a fact with several topics, in a copy, or in a new note about the request that quotes it.

## 2. What each client does today

| | Hermes | Plugin | MCP |
|---|---|---|---|
| Forget | tool, `hermes/tools.py:806` | only the CLI `tr forget`, `cli/tr-cli.ts:442` | tool, `mcp/src/index.ts:1874` |
| Removes | one id | one id | one id |
| Asks before forgetting a pinned memory | yes, needs a new user turn | **no** | yes, needs 5 seconds |
| Forget ledger | yes, `forget_guard.py:444` | no | no |
| Automatic writes checked against it | extraction, retry queue, new Crystals. **Not** imports | no | no |
| Agent-written note about the forget | stored | stored | stored |
| Writes Crystals | yes, also from imports (`imports/engine.py:1670`) | yes, `index.ts:4417`, `:4480` | yes, `totalreclaw_debrief`, `index.ts:1466` |

Two more facts:

- **Neither note in #934 is caught by core `is_forget_request`** (`forget_guard.rs:652`).
- **The plugin keeps a digest:** an active encrypted row compiled from the user's facts (`index.ts:1197`) and injected at session start (`index.ts:3892`). A forget does not rebuild it. Export skips it, so an export check does not see the leak. The plugin also has a hot cache of 30 facts, in memory and on disk (`memory/hot-cache-wrapper.ts`).

## 3. The promise

`complete: true` means:

1. In this vault, among the active rows the client could read just now, none contains the forgotten content, by the exact and word rules in section 6.
2. Every other row the forget changed is listed by id.
3. No pinned row was changed without the user's confirmation.

Anything else is `complete: false` with a reason. A note that only names the topic is fine ("User asked to delete a note about their diet").

Not covered by the promise: the same thing in other words ("vegetarian" / "avoids meat"), other devices that write later, and text outside the vault. Section 10 lists the limits.

## 4. Forget, step by step

A forget reads the whole vault once, removes what is certain, and shows the agent the rest. There is **no LLM call**.

Input: one memory id, as today, plus `confirm_token`.

1. **Resolve** the payload id. Refuse another account's id, as today.
2. **Read all active rows.** Query `id`, `encryptedBlob`, `encryptedEmbedding`; 1,000 per page, ordered by `id`, next page by `id_gt`. Collect all pages, then remove duplicates by payload id over the whole set. Add this process's recent writes, because the subgraph lags (4.4). Any failed page: change nothing, return `deleted: false`, `reason: "reads_unavailable"`, and `retry_after` if the relay sent it.
   - This needs its own query function that throws with the HTTP status. The plugin's and MCP's `gqlQuery` return `null` on errors, and the plugin's `exportAllFacts` returns a partial list. Do not use them here.
3. **Find the target.** Not active: if its text is in the ledger, go on with that text and write no target tombstone. This finishes an earlier incomplete forget. Otherwise return "not found", as today.
4. **Pinned target:** ask first (4.5).
5. **Ledger** (MCP: its in-memory list, section 5): add the entry now, before any write. Remember whether this call added it.
6. **Plan** with core `plan_forget_sweep` (6.2).
7. **Write 1, tombstones,** in one batch, at most 30: target, digest, old summaries, copies, old notes. What does not fit goes to `remaining`.
8. **Write 2, cleaned summaries,** only after write 1 succeeded. Group them by the 32,000 byte limit. MCP has no grouping: copy `groupPayloadsBySize` (`skill/plugin/subgraph/batch-sizing.ts`).
9. **Clear caches** (4.4) and return the result (4.3).

If the target is itself a summary, tombstone it and the digest, and skip the rest. A summary is not one statement.

### 4.1 Session summaries are cleaned

A Crystal that contains the content loses those sentences and list items. The rest is saved as a new row. If nothing is left, it is only tombstoned. At most 10 per forget, newest first by `created_at`; the others go to `remaining`.

If the agent had to do this and did not, the content would stay, which is the bug. Losing a sentence too many is acceptable for machine-written text.

The model is MCP's retype (`mcp/src/tools/retype.ts:205-324`, `:557-570`). **Do not copy the pin rewrites**: the plugin's drops `metadata` (`memory/pin.ts:595`), and they set `created_at` to now.

| Kept | Changed |
|---|---|
| `type`, `source`, `scope`, `volatility`, `importance`, `confidence`, `created_at`, `expires_at`, `agent_name`, `embedding_model_id`, all metadata that did not hit | `id` (new), `text`, cleaned metadata, `entities` (without those that hit), `reasoning` (dropped if it hits), `superseded_by` = old id, search tags and fingerprint from the new text, embedding of the new text if the old row had one |

If a cleaned summary cannot be written, that summary is lost. The result says so (`new_id: null`, `lost: true`). The promise still holds.

### 4.2 Cost and the monthly allowance

Every write counts, tombstones too ([recrystallize-backfill.md §5](recrystallize-backfill.md)). A forget costs 1 unit, plus 2 per cleaned summary, plus 1 per digest, copy or old note. The result gives `writes_used`.

The relay refuses a batch whole when it does not fit ([client-consistency.md](client-consistency.md)). Without a check, write 1 could remove old summaries and write 2 be refused, so the user would lose them. So:

- Before write 1, read `/v1/billing/status`. If the units left do not cover both writes, leave all summaries alone and put them in `remaining`, with `reason: "quota"`. If the status cannot be read, go on.
- If write 1 is still refused for quota, send the target tombstone alone, once. If that fails too, return `deleted: false`, `reason: "quota"`, with the reset date if known.

### 4.3 Result

```json
{
  "deleted": true, "fact_id": "…", "complete": false, "reason": "remaining",
  "also_removed": ["id"],
  "rewritten": [{"id": "…", "new_id": "…", "dropped": 2}],
  "remaining": [{"id": "…", "text": "…", "kind": "fact", "pinned": false}],
  "remaining_count": 1,
  "similar": [{"id": "…", "text": "…"}],
  "unreadable": 0, "writes_used": 4,
  "user_note": "…", "next_step": "…"
}
```

- MCP keeps `deleted_count` and `fact_ids` instead of `deleted` and `fact_id`. `partial`, `was_pinned` and `tx_hash` stay as today.
- Text appears only in `remaining` (at most 20) and `similar` (at most 3), because the agent needs it there. **No fact text in logs**, on the forget and guard paths. This includes the previews at `lifecycle.py:1544`.
- `reason`, first that applies:

| `reason` | When | `deleted` |
|---|---|---|
| `reads_unavailable` | a page failed | false |
| `quota` | allowance too low | true or false |
| `write_failed` | write 1 refused or reverted | false |
| `write_unknown` | write 1 sent, outcome unknown | false |
| `unreadable` | a row could not be decrypted; count in `unreadable` | true |
| `remaining` | rows are left in `remaining` | true |
| `ledger` | the ledger could not be written, so later writes are not checked | true |

**`user_note`** is one or two short sentences for the user, from core `forget_user_note`, so all clients say the same:

- complete: "Removed from your memories."
- `remaining` or `quota`: "Removed, but some other memories still mention it."
- `unreadable`: "Removed, but some memories could not be checked."
- `ledger`: "Removed, but it could come back from a later conversation."
- `write_unknown`: "I could not confirm the removal. Ask me again in a minute."
- any other `deleted: false`: "Nothing was removed."

Then, whenever `deleted` is true: **"An encrypted copy stays on the public blockchain, and some of its words may still be recoverable."**

That is true today, because search tags are not keyed, and after keyed tags, because old tags stay on chain. It matches `docs/SECURITY.md` in [#948](https://github.com/graphprotocol/totalreclaw/pull/948). The guide links to that section.

**`next_step`** is for the agent, also from core. Always: "Tell the user `user_note`. Do not save a note about this request, and do not repeat what was removed." With `remaining`: "Read `remaining`. If one says the same thing, forget it. If it also holds other things, save it again without that part, with replaces. Then forget the first id again to check. Ask the user if you are not sure." With `similar`: "Read `similar`. If one says the same thing in other words, forget it." With a lost summary: "Tell the user that a session summary was lost." After a summary target: "Only this summary was removed. Facts from that session are still stored."

The tool description repeats the first two sentences. SKILL.md alone is not enough.

### 4.4 Races and caches

- **Extraction already running.** Each local writer checks the ledger again just before it submits (section 5). No new locks.
- **Digest.** The generation is the ledger file's modification time. `scheduleDigestRecompile` reads it at the start and again just before the store. If it changed, it stores nothing. The compile also leaves out every fact that hits a ledger entry (`mentions_forgotten`), because the subgraph can still list a row that was just removed.
- **Recent writes.** Hermes: `ledger_for(client)`. Its entries hold only text today: keep the plaintext blob in each entry, and record session Crystals there too. MCP: add `entries(owner)` to `RecentWrites`. It holds no embeddings, so those rows get no cosine. Plugin: a new in-memory list of the blobs the sink stored in the last 15 minutes.
- **Hermes write ledger:** call `.forget(id)` for each removed id. Never clear it: it also hides removed rows that the subgraph still lists.
- **Plugin hot cache:** add `clear()`, which empties memory and deletes the file. Also reset `lastSearchTimestamp` and `lastQueryEmbedding` (`index.ts:318`). `tr forget` runs in another process: it deletes the file, and the gateway compares the ledger modification time before it uses the cache, and clears it on a change.
- **Failed writes.** `write_failed`: take the ledger entry out, but only if this call added it. `write_unknown`: keep it.

### 4.5 Plugin: `memory_forget`

A new agent tool with `memory_id` (alias `fact_id`) and `confirm_token`, like the curation tools (`memory/native-memory.ts:261`). Add it to `contracts.tools` in `openclaw.plugin.json` and to `GATED_TOOL_NAMES` (`memory/tool-gating.ts:46`).

- The steps live in `memory/forget-op.ts` with injected I/O, like `curation-op.ts`. `tr forget` calls the same function. For a pinned memory `tr forget` changes nothing and says to use the tool.
- Pinned confirmation: category `pinned_forget` in `memory/pin-confirm.ts`. Bind all its tokens to a user turn: count `before_agent_start` calls, and accept a token only if the count went up since it was issued. Gap to record: the count is per process, so a scheduled run or another conversation also raises it.
- SKILL.md points to the tool.

MCP cannot see user turns, so its 5-second rule stays (already in Known Gaps).

## 5. New writes must not bring it back

One core function decides for every path: `check_forgotten_write(text, embedding, entries)` returns nothing, or one of:

| Kind | Meaning | Automatic write | Explicit save by the agent |
|---|---|---|---|
| `request` | `is_forget_request` | drop | refuse: `stored: false`, `skipped: "forget_note"` |
| `note` | a note that quotes the content (6.1) | drop | ask the user: the `restates_forgotten` confirmation |
| `restates` | `match_forgotten` | drop | the same confirmation |

A mention alone blocks nothing: "User works near the vet school" is a new fact. After a confirmed `restates`, the ledger entry is released, as Hermes does today. After a confirmed `note`, it is not. New Crystals go through `clean_summary` (6.2). Text with several sentences: check the whole text and each unit.

| Client | Paths to guard |
|---|---|
| Hermes | Extraction, just before `remember_batch` (`lifecycle.py:1492`). Retry queue (`:2474`), including an entry that turns out to be on chain already: forget that one. Session Crystal (`:2769`). Import facts and import Crystals (`imports/engine.py`, both the batch and the single path). Mirror (`hermes/tools.py:663`). Explicit remember: before `_release_forgotten` (`tools.py:346`), which could release the entry when a note is saved. The present embedding and judge checks stay. |
| Plugin | `storeExtractedFacts` (`index.ts:1582`), just before the submit. It covers extraction, the poller, imports and Crystals. `gateExplicitSave` (`memory/explicit-gate.ts:58`), before the `force` and duplicate logic. `tr remember` (`tr-cli.ts:355`): refuse all three kinds, because a separate process has no confirmation. |
| MCP | `remember`, both `totalreclaw_debrief` branches (`index.ts:1458`) and the poller, against a list of what this process forgot. It is in memory only: after a restart only `request` works. Known gap. |

### 5.1 Ledger file (Hermes and plugin)

Same file for both, so clients on one machine share it: `~/.totalreclaw/forgotten-<eoa>.enc`. The plugin derives the EOA once at start, as in `subgraph-store.ts:794`.

- **Key and format come from #945.** The plugin never ships the old format.
- **Lock:** a `<file>.lock` sentinel around read, change and write. Both languages have this code: `pairing/pair-session-store.ts:262` and `pair/session_store.py:253`.
- **Temporary file:** a unique name (process id and random part), then rename.
- **500 entries:** today the oldest entry is lost silently. Instead, entries beyond the newest 500 lose only their embedding. Exact and word rules keep working. No expiry.
- **Unreadable file:** log a warning and store as usual. A forget then returns `reason: "ledger"`.
- In the plugin, file access stays in a module without network code (scanner rule).

## 6. Core (`rust/totalreclaw-core`)

Pure functions with WASM and PyO3 bindings, JSON in and out, like `match_forgotten_json`. Hermes, MCP and the plugin raise their core pin. No Python fallback for the new functions.

### 6.1 In `forget_guard.rs`

**`mentions_forgotten(text, entries) -> Option<id>`.** Let `A` be `guard_tokens(entry)` and `B` be `guard_tokens(text)`. They *overlap* when `A` is not empty and (`A ⊆ B`, or `|A ∩ B| >= 2` and `2·|A ∩ B| >= |A|`).

- No overlap: no mention.
- Overlap and not `adds_relation_word(A, B)`: a mention.
- Overlap and a new relation word: a mention only if one clause from `candidate_clauses` overlaps with `A` and adds no relation word itself. Ignore the clause's word count.

**A hit** = `mentions_forgotten`, or equal `normalize_fact_text` (`write_gate.rs:105`).

**`is_forgotten_note(text, entries) -> bool`.** True if one unit of the text is a mention and matches both, ignoring case:

```
\b(?:forget|forgot|forgotten|delete[ds]?|deleting|deletion|remove[ds]?|removing|removal|erase[ds]?|erasing|erasure|purge[ds]?|wipe[ds]?)\b
\b(?:memory|memories|facts?|remembered|vault|stored information)\b
```

**`split_units(text)`.** The sentence splitter of `check_units` (`forget_guard.py:306-360`), without its 4-unit limit.

**`check_forgotten_write`.** Section 5. Order: `request`, `note`, `restates`. `note` comes first, so that a confirmed note never releases the ledger entry.

### 6.2 New `forget_sweep.rs`

```rust
pub struct SweepRow { pub id: String, pub blob: String, pub cosine: Option<f64> }
pub struct SweepPlan {
    pub tombstone: Vec<String>,          // digest, copies, old notes, emptied summaries
    pub rewrite: Vec<SummaryRewrite>,    // id, text, metadata, entities, reasoning, dropped
    pub remaining: Vec<RemainingRow>,    // id, text, kind, pinned
    pub similar: Vec<RemainingRow>,
}
pub fn plan_forget_sweep(target: &ForgottenEntry, rows: &[SweepRow], clean_summaries: bool) -> SweepPlan;
pub fn clean_summary(blob: &str, entries: &[ForgottenEntry]) -> Option<SummaryRewrite>; // None: nothing left
pub fn forget_user_note(deleted: bool, reason: Option<&str>) -> String;
pub fn forget_next_step(result_json: &str) -> String;
```

`blob` is the decrypted JSON. Core reads kind, pin and texts from it, so clients do not. `cosine` is to the target, from `cosineSimilarity`; sending all embeddings would be too large. `clean_summaries` is false when the allowance is too low.

**Kinds.** Digest: category `dig`. Summary: `metadata.subtype == "session_crystal"` with any source, or type `summary` with source `derived` or `assistant`. All else is a Fact. Pinned: `pin_status == "pinned"` or `st == "p"` in the raw JSON.

**Texts checked.** `text`, `reasoning`, entity names, and every string and string list in `metadata`, except `subtype`, `session_id`, `source_message_ids` and `import_source`. This includes `session_title`, `session_summary` and `files_affected`.

First match wins. The target is skipped.

| Row | Condition | Result |
|---|---|---|
| Digest | always | tombstone |
| Summary | no hit | nothing |
| Summary | hit, and pinned, over 10, or `clean_summaries` false | remaining |
| Summary | hit | rewrite, or tombstone if `clean_summary` returns `None` |
| Fact | hit and pinned | remaining |
| Fact | text equal by `normalize_fact_text` | tombstone |
| Fact | hit and `is_forget_request` | tombstone |
| Fact | hit, or the `paraphrase` rule of `match_forgotten` (it needs only the cosine) | remaining |
| Fact | cosine >= 0.63, best 3 | similar |

**`clean_summary`.** Split `text` and string metadata into units. Drop units and list items that hit, or for which `is_forget_request` is true. Remove empty keys. If `text` is empty, take the first string left in `session_summary`, `key_outcomes`, `lessons`, `open_threads`, `topics_discussed`. If there is none, return `None`.

### 6.3 Vectors

Add `mention_cases`, `note_cases`, `unit_cases` and `write_cases` to `tests/parity/fixtures/forget-guard-v1.json`, and a new `forget-sweep-v1.json`. Rust, PyO3 and WASM read the same files. These values come from a throwaway script on the present Python tokenizer:

| Forgotten | Text | mention | note | request |
|---|---|---|---|---|
| User wants to get a scuba diving certification | User explicitly requested that memories about wanting a scuba diving certification be permanently deleted and never stored again. | yes | yes | no |
| same | The session covered scuba certification planning and a trip budget. | yes | no | no |
| same | The user planned a trip budget for the autumn. | no | no | no |
| same | docs/scuba-certification-plan.md | yes | no | no |
| User has no dietary restrictions | Previous 'no dietary restrictions' fact was deleted at user request; do not assume anything about their diet. | yes | yes | no |
| same | User asked to delete a note about their diet. | no | no | no |
| User enjoys birdwatching | User drinks rooibos tea in the morning, enjoys birdwatching, and wants compressed hours. | yes | no | no |
| User is vegetarian | User's sister is vegetarian | no | no | no |
| same | User is vegetarian and their sister visits in May | yes | no | no |
| same | User is not vegetarian | yes | no | no |
| User has a Facebook account | User deleted their Facebook account | yes | no | no |
| User uses Notion | User deleted old notes in Notion | yes | no | no |
| User works as a vet assistant | User asked to forget that they work as a vet assistant | no | no | yes |
| same | User works near the vet school | yes | no | no |

Sweep vectors: "User is not vegetarian" and "User has 4 kids" (forgotten: 3 kids) go to remaining, never tombstone; a copy that differs only in the final full stop; a pinned copy; a hit only in `topics_discussed`, `session_summary` or `files_affected`; an imported Crystal whose title hits; an emptied Crystal; 11 Crystals; a digest; a target without tokens ("User is 36").

## 7. Tests

Per client, with fake I/O:

1. a failed page changes nothing; the same payload id on two pages counts once;
2. a pinned target or copy is not touched;
3. write 2 is not sent when write 1 failed; a failed write 2 is reported as lost; with too low an allowance summaries are untouched;
4. the ledger entry exists before write 1; after a failure it is gone only if this call added it;
5. a cleaned Crystal keeps every field in 4.1;
6. each `reason` in 4.3 gives `complete: false`;
7. the fact does not come back through a running extraction, a queued retry or a digest compile;
8. each path in section 5 drops or asks;
9. plugin: the hot cache is empty after `memory_forget` and after `tr forget`.

**Staging E2E,** one per client, on `https://api-staging.totalreclaw.xyz` with `X-TotalReclaw-Test: true` and a phrase made in memory. Check by decrypting **all active rows**, digest included. Export is not enough. Write the copy and the Crystal with the library store function, because the write gate stops copies.

| Step | QA invariant |
|---|---|
| Store: a scuba fact, a copy, a birdwatching fact, a fact with birdwatching and two other topics, an unrelated fact, a Crystal that names scuba in one sentence and in `topics_discussed`. Plugin: compile a digest. | |
| Forget scuba: `complete: true`, copy gone, Crystal cleaned, unrelated fact unchanged. | forgotten fact not in vault |
| Save the two notes from #934: the tool asks, nothing is stored. | forgotten fact not in vault |
| Forget birdwatching: `complete: false`, the mixed fact is in `remaining`. Save it again without birdwatching, with `replaces`. Forget the same id again: `complete: true`. | forgotten fact not in vault |
| New session, ask about scuba: neither the recalled context nor the digest has it. | forgotten fact not in chat |

The simulated-user QA ([#920](https://github.com/graphprotocol/totalreclaw/issues/920)) must then pass these invariants. "Changes superseded" belongs to section 8.

## 8. Changed facts (#946): separate, built last

This does not block the forget PRs. The property: no active fact, other than a summary, still gives the old value as current. History ("previously at Northwind") is fine.

**Explicit save.** The texts in #946 were too far apart for a similarity threshold, so ask. After the duplicate gate allows the store, if core `is_change_statement(text)` is true and the call has neither `replaces` nor `force`, store nothing and return `possible_update: true` with up to 5 candidates (`id`, `text`, `pinned`) and:

> This looks like a change. If it makes one of these out of date, call again with replaces=<id>. That removes the whole old memory, so keep what is still true in the new text. If none is out of date, call again with force=true.

Candidates are the rows the gate already loaded, without summaries and digests, sorted by cosine. Rows without an embedding come last, in the loaded order. No candidates: store.

`is_change_statement`, in `write_gate.rs`, ignoring case:

```
\b(?:no longer|any ?more|used to (?:work|live|be|have)|previously|formerly|changed|switched|swapped|moved (?:to|from)|quit|gave up|replaced)\b
\binstead\s*(?:[.,;!?]|$)
```

| Text | Change |
|---|---|
| User changed jobs: now works at Saffron Works (previously Northwind) | yes |
| User dropped birdwatching and took up cello instead | yes |
| User prefers tea instead of coffee | no |
| User is working on the Q4 report right now | no |
| User is used to cold weather | no |

"Instead" counts only at the end of a clause. Without it, the hobby change in #946 is missed.

**Extraction.** Add to Rule 1: "One topic per memory: a drink, a hobby and a work schedule are three memories." Six places: core `src/prompts/extraction.md` and `compaction.md`, and both prompts in `skill/plugin/extraction/extractor.ts` and `mcp/src/extraction/extractor.ts`.

**#930** must land with this: today the plugin drops an update pair that the judge did not answer.

**E2E:** save the job change without `replaces`: `possible_update`. Save with `replaces`: the old job is inactive. Invariant: changes superseded.

## 9. PRs

| # | PR | Needs | Blocks launch |
|---|---|---|---|
| 1 | Core: section 6, bindings, vectors | | yes |
| 2 | Write guards and ledger: section 5; one commit or PR per client | 1 in a core release candidate; #945 for the plugin | yes |
| 3 | Forget: section 4; one commit or PR per client | 2 | yes |
| 4 | Staging E2E: section 7 | 3 | yes |
| 5 | Changed facts: section 8 | 1 released, #930 | separate decision |

Each PR updates its changelog and the CLAUDE.md matrix or Known Gaps. PR 3 updates "Forget a memory" in `docs/guides/memory-types-guide.md`.

Later, not for launch: a persisted MCP ledger; an LLM judge inside a forget, only if QA shows that agents ignore `remaining`; the vault app's delete, which still removes one row.

## 10. Limits to state in the guide

- The chain keeps the encrypted copy and its search tags.
- The current chat, the host's transcripts and its memory files (`USER.md`, `MEMORY.md`) are outside the vault.
- Another device that is running can write the content again. The ledger is local.
- The rules compare words of 3 or more letters and do not fold word forms ("work" / "works"). A short fact with one common word gives false alarms. The relation words and the note rule are English only.
- Content that exists only inside a mixed fact cannot be forgotten by id. The agent saves that fact again without it, with `replaces`. That is an update: no ledger entry and no sweep.

## 11. Only if self-hosted mode returns

Self-hosted mode does not work today ([#951](https://github.com/graphprotocol/totalreclaw/issues/951)). Until then `memory_forget` and the sweep return an error there. If it returns:

- `query` forget in MCP deletes up to 50 matches without asking (`mcp/src/tools/forget.ts:92`). It must list them and delete nothing.
- The server keeps the row and marks it inactive (`server/src/db/database.py:601`). `user_note` needs its own second sentence, and the docs that say the row is deleted are wrong.
- The sweep needs an endpoint that lists all rows.

## 12. Decisions that change what users see

| # | Decision | Recommendation |
|---|---|---|
| D1 | A forget can say "some other memories still mention it" and need a second step | Yes |
| D2 | Session summaries are cleaned automatically, and one can be lost if a write fails | Yes |
| D3 | A forget can use up to 40 units of the allowance (30 tombstones, 10 cleaned summaries); the result says how many | Yes |
| D4 | The user always hears that an encrypted copy stays on the blockchain and that words may be recoverable | Yes |
| D5 | While reads are paused, nothing is removed and the user can retry | Yes |
| D6 | OpenClaw gets `memory_forget`, with confirmation for pinned memories | Yes |
| D7 | A pure "user asked to forget X" note is refused; a note that quotes the content needs the user's yes | Yes |
| D8 | One unreadable row makes every forget "not fully checked" | Yes, but see how often it happens in QA |
| D9 | Saving a change without `replaces` asks which memory it replaces (section 8) | Yes, after the forget work |
