# Complete forget

**Status:** Draft, not implemented. Launch blocker for privacy.
**Issues:** [#934](https://github.com/graphprotocol/totalreclaw/issues/934) (forgotten fact survives), [#946](https://github.com/graphprotocol/totalreclaw/issues/946) (changed fact keeps the old value).
**Related, with their own fixes:** [#887](https://github.com/graphprotocol/totalreclaw/issues/887), [#930](https://github.com/graphprotocol/totalreclaw/issues/930), [#935](https://github.com/graphprotocol/totalreclaw/issues/935), [#936](https://github.com/graphprotocol/totalreclaw/issues/936), [#945](https://github.com/graphprotocol/totalreclaw/issues/945).
**Clients:** Hermes (`python/`), OpenClaw plugin (`skill/plugin/`), MCP server (`mcp/`).
**Code references** are to `main` at `c577df7b`.

## 1. Problem

A user asks to forget something. The client tombstones that one fact and reports success. The content is still in the vault, in one of these places:

- **(a) New writes.** A note about the request quotes the fact, or a later session summary (Crystal) repeats it.
- **(b) Existing facts.** An earlier Crystal, a multi-topic fact or a near copy still contains it.
- **(c) Old values.** The user changed something ("I changed jobs"). The new value is stored and the old one stays active.

## 2. What each client does today

| | Hermes | OpenClaw plugin | MCP (managed) |
|---|---|---|---|
| Entry point | tool `totalreclaw_forget`, `hermes/tools.py:806` | CLI only: `tr forget`, `cli/tr-cli.ts:442`. SKILL.md:101 sends the agent there | tool `totalreclaw_forget`, `mcp/src/index.ts:1874` |
| What it removes | one fact id | one fact id | one fact id |
| Pinned fact | asks first (`tools.py:822`) | **no check** | asks first (`index.ts:1936`) |
| Forget ledger | yes, encrypted file, `forget_guard.py:444` | none | none |
| Blocks restatements by auto-extraction | yes, `agent/lifecycle.py:1339`, `:503` | no | no |
| Blocks the deletion note | only the phrasings in core `is_forget_request`, `forget_guard.rs:652` | no | no |
| Blocks an agent-written note (explicit save) | no | no | no |
| Later Crystals scrubbed | yes, `lifecycle.py:2616`, rules only | no, `index.ts:4413`, `:4476` | no Crystals |
| Earlier Crystals and multi-topic facts | not looked at | not looked at | not looked at |
| Says why a forget failed | no: `operations.py:1361` turns every write error into `success: False` | yes | yes |

Three more facts matter for the design:

1. **Both notes in #934 pass `is_forget_request`.** "User explicitly requested that memories about … be permanently deleted" and "Previous '…' fact was deleted" match none of its patterns.
2. **The plugin has a second copy: the digest.** It is an active encrypted row compiled from the user's claims (`skill/plugin/index.ts:1197`) and injected at session start (`index.ts:3892`). It is rebuilt only when enough new claims exist or it is old (`extraction/claims-helper.ts:815`, `:834`). A forget does not trigger that, so the forgotten value keeps being injected. Export and recall skip digest rows, so an export check does not see this. The plugin also has a hot cache of recent facts (`index.ts:3939`) that `tr forget`, a separate process, does not clear.
3. **MCP self-hosted `query` forget deletes up to 50 recall matches** with no pin check and no list first (`mcp/src/tools/forget.ts:92-97`). That is silent over-deletion.

## 3. What "forgotten" means

After a forget returns `complete: true`:

1. **No active row in the vault states the forgotten content.** Rows are facts (text, reasoning, entity names), Crystals (text and metadata lists) and the digest.
2. **Every row that was changed is listed** in the result. Nothing else was touched.
3. **No pinned row was touched** without the user's confirmation.
4. **Later automatic writes do not bring the content back**, on a client with a ledger.

A note that only names the topic is fine ("User asked to delete a note about their diet"). A note that gives the value is not ("the 'no dietary restrictions' fact was deleted").

If the client cannot show 1, it returns `complete: false` and lists what remains. It never claims success.

"States" is decided by the core rules in section 5, so it can be tested. The rules compare words. A restatement that shares no content word ("vegetarian" / "avoids meat") is not something they can prove. Those go to the agent in a separate `similar` list (section 4.3).

## 4. Design

One idea: **a forget reads the whole vault once, removes only what is certain, and shows the agent the rest.**

- Certain: the target itself, exact copies, deletion notes about it, the digest, and Crystal sentences that contain it.
- Everything else is returned with its id and text. The agent, which is already an LLM and has the user in front of it, calls forget again with those ids or rewrites the fact.

There is **no LLM call inside a forget**. The three clients then behave the same, and there is no LLM failure to handle. If the agent ignores the list, the tool has still said `complete: false`.

### 4.1 Steps (all clients)

Input: one or more fact ids (`fact_ids`, max 10; the current single-id parameter stays).

1. Resolve ids to payload ids. Refuse another account's id, as today.
2. **Read all active rows**, 1,000 per request, by cursor (`id_gt`), with `encryptedBlob`, `encryptedEmbedding` and `createdAt`. Any failed page means the read failed. The subgraph lags, so add the facts this process has just written: `ledger_for(client).candidates()` on Hermes, `RecentWrites` on MCP, and on the plugin a new in-memory list of what the sink stored in the last 15 minutes.
3. If the read failed: change nothing and return `deleted: false`, `reason: "reads_unavailable"`, and the retry time when known.
4. If a target is pinned: run the existing confirmation flow and change nothing until it is confirmed. With several ids, the token is bound to the sorted list of ids.
5. **Plan** with core `plan_forget_sweep` (section 5.2).
6. Write the ledger entry **before** submitting, so an extraction that is already running sees it. Take it out again if the write certainly did not land (refused, reverted, nothing sent). Keep it when the outcome is unknown.
7. Submit (section 4.4), then clear local caches: write ledger and view cache on Hermes, hot cache on the plugin, recent writes on MCP.
8. Return the result (section 4.5).

A target that is already inactive, but whose text is in the ledger, runs steps 2 to 8 with the ledger text. So a repeated call finishes a forget that was cut short.

A target that is itself a Crystal is tombstoned, and the sweep is skipped. A summary is not one statement, so sweeping for all of it would hit unrelated facts.

### 4.2 Earlier Crystals: rewrite, do not tombstone

A Crystal is rewritten by **dropping whole sentences and list items** that contain the forgotten content. If no narrative sentence is left, it is tombstoned.

Why not tombstone it:

- A Crystal covers a whole session. Deleting it because one sentence matches loses the rest, and the user did not ask for that.
- Dropping sentences needs no LLM and cannot invent text. Hermes already does this before it stores a Crystal (`_scrub_crystal`, `lifecycle.py:2616`).
- The cost is 2 units of the monthly allowance, against 1.

The rewrite keeps `created_at`, `session_id`, scope, importance and all other metadata, and gets a new id. Search tags are computed from the new text. If the old row had an embedding, embed the new text. Follow `_change_claim_status` (`operations.py:1759`) and `memory/pin.ts:646`: they already write `[tombstone, new]` with metadata kept.

Pinned Crystals are not rewritten. They go to `remaining`.

### 4.3 Earlier facts: never changed automatically

A user fact that contains the forgotten content and something else is not touched. It goes to `remaining`. The agent then does one of two things:

- it says the same thing: call forget again with that id;
- it holds other things too: save it again without that part, using `replaces=<id>`.

The one exception is an unpinned **exact copy** (same text after `normalize_text`), and a **deletion note**. Both are tombstoned and listed in `also_removed`.

Near copies are not removed automatically. Word rules cannot tell "User is not vegetarian" from "User is vegetarian", or "4 kids" from "3 kids": short words are not compared.

`similar` holds up to 5 more rows that did not match by words: facts with cosine >= 0.63 to the target (`JUDGE_FLOOR_FORGET`), and up to 2 Crystals from the target's own session (same `session_id`; otherwise written within 24 hours after it). They do not make the result incomplete, because most are only related. The result asks the agent to read them.

### 4.4 Writes and their cost

Each inner call costs 1 unit of the monthly allowance, and a tombstone counts like a store ([recrystallize-backfill.md §5](recrystallize-backfill.md)).

| Action | Units |
|---|---|
| Target, exact copy, deletion note, digest | 1 each |
| Crystal rewritten | 2 |
| Crystal tombstoned | 1 |

- Typical forget: 1 to 4 units. The result always gives `writes_used`.
- **Cap: 10 Crystals per call**, newest first. The others go to `remaining` with `kind: "summary"`. The agent asks the user before going on, because this uses the allowance. A repeated call does the next 10.
- One batch when it fits the client's existing limits (count and bytes). If not: tombstones of facts, notes and digest first, then the Crystal pairs. **Never split a `[tombstone, new]` pair** across two operations.
- If the allowance is too low for the whole batch, nothing lands. Then send the target tombstones alone, once. If that lands, return `complete: false` with `reason: "quota"` and the rest in `remaining`. If it does not, return `deleted: false` with `reason: "quota"` and the reset date.
- If a later operation fails, its Crystals go to `remaining`.

Reads: one request per 1,000 active facts, plus the existing check that the tombstone is indexed. A topical search costs about 11 requests or more and cannot see Crystal metadata, which has no search tags. So the full read is both cheaper against the hourly limit (#936) and complete.

### 4.5 Result

Hermes and plugin. MCP keeps `deleted_count` and `fact_ids` and adds the other fields.

```json
{
  "deleted": true,
  "fact_ids": ["…"],
  "complete": false,
  "also_removed": [{"id": "…", "text": "…", "why": "copy | note"}],
  "rewritten": [{"id": "…", "new_id": "…", "dropped": ["…"]}],
  "remaining": [{"id": "…", "text": "…", "kind": "fact | summary", "pinned": false}],
  "remaining_count": 1,
  "similar": [{"id": "…", "text": "…"}],
  "unreadable": 0,
  "writes_used": 3,
  "user_note": "…",
  "next_step": "…"
}
```

- `deleted` keeps its meaning: the target tombstones landed.
- `complete` is true only if every planned write landed and `remaining` is empty.
- `remaining` lists at most 20; `remaining_count` is the full number.
- `unreadable`: rows that could not be decrypted. Reported, because the client cannot say what is in them.
- `partial` and `was_pinned` stay as they are.
- A Crystal tombstoned because nothing was left is in `rewritten` with `new_id: null`.

**`user_note`: the sentence for the user.** It is honest about the chain. Managed mode, exact text, built in core so that all clients say the same:

> Removed from your memories; an encrypted copy stays on the public blockchain and can only be read with your keys.

When `complete` is false, this comes first: "Some memories still mention it." On a self-hosted server the second half is "your server keeps an encrypted copy, marked as deleted" (`server/src/db/database.py:601` sets `is_active = false`; it does not delete the row).

The tool description says: "Tell the user `user_note`." The same sentence goes in `docs/guides/memory-types-guide.md` § "Forget a memory", which today says that self-hosted "deletes the row". Correct that, and the same claim in `docs/specs/totalreclaw/flows/07-storage-modes.md`.

**`next_step`: the instruction for the agent.** Always present:

> Do not save a note about this request, and do not repeat what was forgotten.

When `remaining` is not empty, add: "These memories still contain it. If one says the same thing, forget it too (pass its id). If it also holds other things, save it again without that part, using replaces. Ask the user first if a memory is pinned or if you are not sure." When `similar` is not empty, add: "Read `similar`: if one says the same thing in other words, forget it too."

Put this in the result and the tool description, not only in SKILL.md. SKILL.md prose did not hold before (#563).

## 5. Core (`rust/totalreclaw-core`)

All rules are pure and go in core, with WASM and PyO3 bindings. JSON in, JSON out, like the existing `match_forgotten_json`.

### 5.1 Additions to `forget_guard.rs`

**`mentions_forgotten(text, entries) -> Option<id>`**: does `text` contain the content of an entry? Needs no embedding.

- `A` = `guard_tokens(entry)`, `B` = `guard_tokens(text)`.
- Match when `A` is not empty, `B` adds no relation word (`adds_relation_word`), and either `A ⊆ B`, or `|A ∩ B| >= 2` and `2·|A ∩ B| >= |A|`.
- If only the relation-word test fails, run the same test on each clause (`candidate_clauses`). So "User is vegetarian and their sister visits" matches, and "User's sister is vegetarian" does not.

**`is_forgotten_note(text, entries) -> bool`**: is `text` a note about a deletion? True for any unit of the text where:

- `is_forget_request(unit)` is true; or
- the unit has a deletion word (forget/forgot/forgotten, delet-, remov-, eras-, purg-, wipe/wiped) **and** a memory word (memory, fact, record, entry, note, information, stored, remembered, vault, and plurals) **and** `mentions_forgotten(unit)`.

All three are needed. With an entry "User has a Facebook account", "User deleted their Facebook account" is a real fact and must stay storable.

**`split_units(text) -> Vec<String>`**: the sentence splitter. Move it from Python (`check_units`, `forget_guard.py:328`), without the 4-unit limit. The Python caller keeps its limit.

`plan_forget_judge` calls `is_forgotten_note` where it calls `is_forget_request` now.

### 5.2 New module `forget_sweep.rs`

```rust
pub struct SweepTarget { pub id: String, pub text: String, pub embedding: Option<Vec<f64>>,
                         pub session_id: Option<String>, pub created_at: i64 }
pub struct SweepRow {
    pub id: String,
    pub kind: RowKind,              // Fact | Summary | Digest
    pub pinned: bool,
    pub text: String,
    pub extra: Vec<String>,         // Fact: reasoning, entity names
    pub lists: BTreeMap<String, Vec<String>>, // Summary: metadata string lists
    pub embedding: Option<Vec<f64>>,
    pub session_id: Option<String>,
    pub created_at: i64,
}
pub enum SweepAction {
    Tombstone { id: String, why: String },   // "copy" | "note" | "digest" | "summary_empty"
    Rewrite { id: String, text: String, lists: BTreeMap<String, Vec<String>>, dropped: Vec<String> },
    Remaining { id: String },
    Similar { id: String },
}
pub fn plan_forget_sweep(targets: &[SweepTarget], rows: &[SweepRow], max_summaries: usize)
    -> Vec<SweepAction>;
pub fn forget_user_note(managed: bool, complete: bool) -> String;
```

Rules, first match wins. Target ids are skipped. "Hit" on a string = `mentions_forgotten`, or an exact match.

| Row | Condition | Action |
|---|---|---|
| Digest | always | Tombstone |
| Summary | no unit, list item or note hits | Similar if from the target's session, else nothing |
| Summary | hits, pinned or over the cap | Remaining |
| Summary | hits | Rewrite without the units and items that hit or are notes; Tombstone if no narrative unit is left |
| Fact | pinned, and a hit, a note or `match_forgotten` matches | Remaining |
| Fact | exact copy, or `is_forgotten_note` | Tombstone |
| Fact | text or `extra` hits, or `match_forgotten` matches | Remaining |
| Fact | cosine >= 0.63 | Similar |

`RowKind::Summary` = v1 type `summary` or `metadata.subtype == "session_crystal"`, **and** source `derived` or `assistant`. A summary the user wrote is a Fact. The client sets the kind. All string lists in the metadata are checked, except `source_message_ids`.

The digest is always dropped because a paraphrase inside it cannot be excluded, and the plugin compiles a new one by itself (`digest/digest-sync.ts:540`). Every client does this, because Hermes and the plugin can share a vault.

### 5.3 Addition to `write_gate.rs`

**`is_change_statement(text) -> bool`**: a whole-word match on: no longer, anymore, used to, previously, formerly, instead, changed, switched, swapped, moved to/from, quit, stopped, gave up, dropped, replaced, now. Used in section 7.

### 5.4 Vectors

Extend `tests/parity/fixtures/forget-guard-v1.json` with `mention_cases`, `note_cases` and `unit_cases`. Add `forget-sweep-v1.json` and `change_cases` in `write-gate-v1.json`. Rust, PyO3 and WASM read the same files.

The rules were tried on these texts with a throwaway script on top of the current Python tokenizer. Each gave the value shown.

| Forgotten | Text | mention | note |
|---|---|---|---|
| User wants to get a scuba diving certification | User explicitly requested that memories about wanting a scuba diving certification be permanently deleted and never stored again. | yes | yes |
| same | The session covered scuba certification planning and a trip budget. | yes | no |
| same | The user planned a trip budget for the autumn. | no | no |
| User has no dietary restrictions | Previous 'no dietary restrictions' fact was deleted at user request; do not assume anything about their diet. | yes | yes |
| same | User asked to delete a note about their diet. | no | no |
| User enjoys birdwatching | User drinks rooibos tea in the morning, enjoys birdwatching, and wants compressed hours. | yes | no |
| same | User asked about birdwatching binoculars. | no | no |
| User is vegetarian | User's sister is vegetarian | no | no |
| same | User is vegetarian and their sister visits in May | yes | no |
| same | User avoids meat | no | no |
| User has a Facebook account | User deleted their Facebook account | yes | no |
| User works as a vet assistant | User works near the vet school | yes | no |

The last row is a false alarm we accept: the fact is shown to the agent, not deleted.

`is_change_statement` gave true for "User changed jobs: now works at Saffron Works (previously Northwind)" and "User dropped birdwatching and took up cello instead", and false for "User works at Saffron Works" and "User has used Rust to build a parser".

Sweep vectors must also cover: a negated copy and a changed number (both Remaining, not Tombstone), a pinned exact copy, a Crystal with a hit only in `topics_discussed`, a Crystal left empty, more than `max_summaries` Crystals, a digest, and a target with no tokens ("User is 36").

## 6. New writes that bring it back (a)

The same two rules at every write path:

- **Automatic write** (extraction, queued drain, mirror, poller): drop it when `is_forgotten_note`, or when the existing restatement check matches. A mention alone does **not** block an automatic fact: "User works near the vet school" is a new fact.
- **Crystal:** drop each unit and list item that is a hit or a note.
- **Explicit save by the agent:** when `is_forgotten_note`, store nothing and return `stored: false`, `skipped: "forget_note"`, and the first `next_step` sentence above. No override token: such a note is never a memory. An explicit save that restates the fact itself keeps the present Hermes flow: the user is asked (`forgotten_confirm.py`).

| Client | Change |
|---|---|
| Hermes | `_restates_forgotten` (`lifecycle.py:515`) and `_scrub_crystal` (`:2623`) use the new rules. `remember` (`hermes/tools.py`) refuses the note; today `forgotten_confirm.py` lets it pass on purpose. Port the new functions to the Python fallback. |
| Plugin | New ledger with the same path, format and limits as Hermes, so two clients on one machine share it: `~/.totalreclaw/forgotten-<eoa>.enc`. Check it in `storeExtractedFacts` (`index.ts:1582`), which also stores Crystals, and in `gateExplicitSave` (`memory/explicit-gate.ts:58`). Check again just before submitting. An unreadable ledger logs a warning and does not block writes. |
| MCP | No ledger file. `is_forget_request` needs none. For the rest, keep the texts forgotten by this process in memory and use them in `remember`, `debrief` and the poller. |

If [#945](https://github.com/graphprotocol/totalreclaw/issues/945) lands first, the plugin uses its new key and format. If not, both clients change together there.

The plugin's file access goes through `fs-helpers.ts`, in a file with no network code (scanner rule).

### 6.1 Plugin: `memory_forget` tool

Add an agent tool `memory_forget` (`fact_ids`, `confirm_token`), next to the curation tools in `memory/native-memory.ts:261` and in `contracts.tools` in `openclaw.plugin.json`. Reasons: the ledger, digest and hot cache live in the gateway process; the pinned check needs a confirmation flow, which exists for tools (`memory/pin-confirm.ts`); and agents confuse `tr` with the coreutils command (#928).

Put the steps in `memory/forget-op.ts` with injected I/O, like `curation-op.ts`. `tr forget` calls the same function and stays as a manual command. SKILL.md:101 and :103 point to the tool.

Do not reuse `exportAllFacts` (`cli/tr-cli-export-helper.ts:48`) for step 2 as it is: it returns a partial list when a page fails.

### 6.2 MCP minimum for launch

- Managed forget runs section 4.1 with the core planner.
- Notes are refused, as above.
- Self-hosted `query` forget **deletes nothing**. It returns the matches (id, text) and asks for ids. Self-hosted forget by id stays a single delete and returns `complete: false` with `reason: "not_checked"`; the sweep there is later work.
- Known gap to record: after a restart MCP does not remember what was forgotten.

## 7. Changed facts (c)

A change is not a forget. History is fine ("previously at Northwind"), and so are dated Crystals. The property: **no active fact, other than a summary, still gives the old value as current.**

The job change in #946 was not close enough to the old fact for a similarity threshold. So do not use one. Ask instead.

**Explicit save, all three clients.** After the present duplicate gate allows a store, if `is_change_statement(text)` and the call has neither `replaces` nor `force`: store nothing, and return the 5 closest candidates that the gate has already loaded (no more reads):

```json
{"stored": false, "possible_update": true,
 "candidates": [{"id": "…", "text": "…", "pinned": false}],
 "reason": "This looks like a change. If it makes one of these out of date, call again with replaces=<id> (or a list of ids). replaces removes the whole old memory, so keep anything in it that is still true. If none is out of date, call again with force=true."}
```

- No candidates: store as today.
- `replaces` accepts a list, max 5. Old facts are tombstoned after the new one passed every check, as today. Pinned ones go through the confirmation. The token is bound to the ids and the new text.
- If loading candidates fails, store as today and add `not_checked: true` to the result.

A wrong guess costs one more tool call and no write.

**Automatic extraction.** Add to Rule 1 of the extraction prompt: "One topic per memory. Split a sentence about a drink, a hobby and a work schedule into three." It goes in core `src/prompts/` and in the plugin's own copy in `extraction/extractor.ts`, for both the normal and the compaction prompt. A fact with one topic can be replaced cleanly.

The plugin also needs #930: today an unjudged update pair at >= 0.85 is dropped, so the new value is lost. That fix has its own issue and must land for launch. #887 is a rare loss of a memory, not a privacy leak, and does not block launch.

## 8. Tests

Unit and parity: the vectors in 5.4, plus these per client, with fake I/O:

1. a failed page changes nothing;
2. a pinned target or copy is not touched;
3. a quota refusal falls back to the target alone, once;
4. the ledger entry exists before submit, and is gone after a certain failure;
5. a `[tombstone, new]` pair is never split;
6. a rewritten Crystal keeps all other metadata;
7. a result with `remaining` never says `complete: true`;
8. a forget during a running extraction does not let the fact back in.

**Staging E2E**, one scenario per client, against `https://api-staging.totalreclaw.xyz` with `X-TotalReclaw-Test: true` and a phrase generated in memory. Decrypt **all active rows** for the check, digest included. Do not use the export tool for it. The write gate stops an exact copy, so write the copy and the Crystal with the client library's store function.

| Step | QA invariant |
|---|---|
| Store a scuba fact, an exact copy, a birdwatching multi-topic fact and an unrelated fact. Write a Crystal that mentions scuba in one sentence and in `topics_discussed`. On the plugin, compile a digest. | |
| Forget scuba. Expect `complete: true`, the copy removed, the Crystal rewritten, the unrelated fact unchanged. | forgotten fact not in vault |
| Try to save the two notes from #934. Expect `skipped: "forget_note"`. | forgotten fact not in vault |
| Forget birdwatching. Expect `complete: false` with the multi-topic fact in `remaining`. Save it again without the hobby through `replaces`. Forget again by the same id: `complete: true` (Hermes, plugin). | forgotten fact not in vault |
| New session: ask about scuba. The recalled context and the injected digest do not contain it. | forgotten fact not in chat |
| Save the job change without `replaces`. Expect `possible_update`. Save with `replaces`. The old job is inactive. | changes superseded |

Then the simulated-user QA run (#920) on Hermes and OpenClaw must pass these three invariants.

## 9. PRs

| # | PR | Depends on | Launch |
|---|---|---|---|
| 1 | Core: section 5, bindings, vectors | none | **yes** |
| 2 | Hermes: note rule at all write paths, explicit refusal, Python fallback (6) | none (fallback); core RC later | **yes** |
| 3 | Hermes: forget sweep, result, failure reasons from `forget_fact` (4) | 1 | **yes** |
| 4 | Plugin: ledger and guard in the sink, `memory_save` and Crystals (6) | 1 | **yes** |
| 5 | Plugin: `memory_forget`, sweep, digest and hot cache (4, 6.1) | 4 | **yes** |
| 6 | MCP: sweep, note refusal, `query` returns matches (6.2) | 1 | **yes** |
| 7 | All three: `possible_update`, `replaces` list, prompt rule (7) | 1 | **yes** |
| 8 | Staging E2E scripts (8) | 3, 5, 6, 7 | **yes** |

PRs 3 to 7 need a published core release candidate that has PR 1. The plugin needs the functions from the package, so it has no fallback copy. If the installed core lacks them, Hermes uses its Python fallback, and MCP and the plugin return `complete: false` with `reason: "not_checked"`.

Each PR updates its changelog. PRs 5 to 7 update the CLAUDE.md matrix and Known Gaps. PR 3 updates the guide.

**Not for launch:**

- MCP ledger file, and sharing the ledger between machines.
- Sweep on self-hosted servers.
- An LLM that judges or rewrites facts inside the forget. Add a judge only if QA shows that agents ignore `remaining`.
- Automatic UPDATE on a multi-topic fact: the judge replaces the whole old fact (`same_fact_judge.rs`, `resolve_judged_write`). The prompt rule makes this rare.
- Vault app delete (`app/src/hooks/useVault.ts`): still one row. It should call the same planner.

## 10. Limits to state in the guide

- The encrypted copy on the chain stays. Anyone who gets the keys can read it.
- The current chat, the host's own transcripts and its memory files (`USER.md`, `MEMORY.md`) are not in the vault. A forget does not change them, and an agent can still quote them.
- Another client or machine that is running can write the content again from its own conversation, because the ledger is local.
- The rules compare words of 3 or more letters, and the note rule knows English only. Other languages get exact matches, shared words and `similar`.
- A Crystal that says the same thing with other words is found only through `similar`.

## 11. Decisions that change what users see

| # | Decision | Recommendation |
|---|---|---|
| D1 | A forget can answer "some memories still mention it" and need a second step | Yes. The alternative is to guess and delete too much, or to claim success. |
| D2 | Earlier session summaries are edited automatically, and the user is told | Yes. |
| D3 | A forget can use more than 1 unit of the monthly allowance; cap of 10 summaries (20 units) per call, then ask | Yes, and always show `writes_used`. Not charging for tombstones would be better for users, but that is a relay decision. |
| D4 | The user always hears that an encrypted copy stays on the public blockchain | Yes, with the sentence in 4.5. Align the wording with [#927](https://github.com/graphprotocol/totalreclaw/issues/927). |
| D5 | When reads are paused, a forget changes nothing and gives a retry time | Yes. It is simple to retry. Keeping the target active for up to an hour is the cost; #936 should make pauses rare. |
| D6 | OpenClaw gets a `memory_forget` tool, and pinned memories need a confirmation there | Yes. |
| D7 | Notes about deletions can never be saved, even if the user asks | Yes. A note that does not give the value can be saved, unless it is worded as a forget request. |
| D8 | MCP self-hosted `query` forget lists matches instead of deleting them | Yes. It is a breaking change for scripts; put it in the changelog. |
| D9 | Saving a change without `replaces` asks which old memory it replaces | Yes. It costs one more tool call. |
