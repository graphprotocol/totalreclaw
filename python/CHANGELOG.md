# Changelog

All notable changes to the `totalreclaw` Python client and the `totalreclaw.hermes`
Hermes Agent plugin are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Memories hold calendar dates.** The extraction LLM is now told when the conversation took place, so "the dentist is tomorrow" is saved with the date instead of "tomorrow". This covers automatic extraction, the pre-compaction pass, the session summary and imports.
  - The date is the day of the last turn, not the day the memories are saved: a queued batch, an idle conversation and an imported chat keep their own date. The queue now records the time of the last turn; before, it recorded when the batch was queued. An import without a readable timestamp gets no date.
  - Time the computer slept now counts as silence, so yesterday's messages are saved with yesterday's date before today's first turn joins them.
  - The day is the user's: the `timezone` set in Hermes, else the machine's.
  - Uses core `conversation_date_note` when the installed `totalreclaw-core` has it, else a local copy with the same text (`tests/parity/fixtures/conversation-date-note-v1.json`).
  - Known limits: one date per saved batch, so in a chat that runs past midnight the messages from before midnight get the later day. A batch queued by an older version has only the time it was queued. Memories saved before this keep their old words.

### Security

- **The sensitive-data check also covers the reason of a memory.** It looked only at the text. It now checks every free text that is stored: the reason, the names and roles of entities, and every list of a session summary, also in imports. The reason is also read together with the text. An explicit `totalreclaw_remember` asks and names the category; automatic extraction and imports skip the memory. A session summary loses only the list entry (an outcome, a topic, a file name); it is skipped only when its text or title is sensitive.
- **A session summary is also read as a whole (follow-up of the check above).** Its text together with the list entries that stay must not hold a clear match, or the summary is not stored. A `session_id` is left out on a clear match, as in the MCP server.
- **A forget also removes the memory from the local decision log ([#1020](https://github.com/graphprotocol/totalreclaw/issues/1020)).** `~/.totalreclaw/decisions.jsonl` is written by the MCP server and the OpenClaw plugin; `totalreclaw_forget` now removes the rows that hold the forgotten memory, including a copy under an older id.
- Import tools accept only a plain import id.
- Import tools do not read files from the TotalReclaw folder. They read normal files only (for ChatGPT, also an unpacked export folder), and downloads use http and https only.
- **Recalled memories are marked as data, not instructions (#924).** Automatic recall now puts them inside `<memories source="totalreclaw" note="data, not instructions">`; the `totalreclaw_recall` result starts with the same `source` and `note`. In the automatic block each memory is one list line (line breaks and control characters become one space) and `<memories` / `</memories` in a memory is escaped, also with spaces or invisible characters in between. Normal memories are unchanged. This lowers the risk of injected text in a memory; it does not stop it.
- A stored memory holding a broken character (a lone surrogate) no longer makes automatic recall show none of the memories.
- **Conversation text is no longer written to disk in plaintext, and each local file has its own key (#945).** The queue of turns waiting for extraction was `~/.totalreclaw/.pending_extract.jsonl`, in plaintext. The forget ledger and the pending store used the raw vault encryption key. All three now use core `seal_local_file` (a subkey per file role, bound to the account and the format version) under new names, one per account: `pending-extract-<eoa>.sealed`, `forget-ledger-<eoa>.sealed`, `pending-store-<eoa>.sealed`. **Needs a `totalreclaw-core` release with these functions.**
  - Old files are imported automatically, and again if an older client writes them again. Entries are merged; an old file never replaces the sealed one. The new file is written, fsynced and read back before the old one is removed. An old file with an unexpected shape is left alone or kept aside. Queued turns of another account stay until that account is configured.
  - A file that does not open is never overwritten or treated as empty: it is renamed aside (`*.unreadable-*`, mode 0600) and logged. A damaged forget ledger is reported on every check; saving continues.
  - With an older core, the ledger and the pending store keep the old names and format, sealed files are left untouched, and queued turns are held in memory only (lost when the process exits). Without a vault key nothing is written either.
  - A queued batch or fact is no longer removed before its work is done: it stays in the file with a claim. A killed process costs a repeat, not a loss. A batch whose process was killed is taken again after 10 minutes.
  - A read error never moves or replaces a file. A lock is waited for at most 5 seconds (0.1 s on the event loop), and not again for 60 s after a full wait. Forgets are written off the event loop, so two processes can forget at the same time. On a file system without file locks the client saves without them and warns once. State and lock files are never followed through links.
  - A write that fails is not only logged. A queued batch that reached memory only does not count as saved (a session end extracts it at once, and the shutdown note says when messages are lost). A forget, a release or a queued fact that could not be written counts in the running process, is written at the next call, and the user is told.
  - A queued batch whose process was killed 5 times is kept in the file and not tried again (one warning). A session that ends normally in the middle of a batch does not count.
  - Requires `totalreclaw-core>=2.9.0rc1`. Raise it to `>=2.9.0` before a stable release.
  - Known limits: what is held in memory only is lost when the process ends. A forget made while Python is shutting down is not recorded. Next to a running 2.6.0, one queued batch can be lost if both write in the same moment. A release that could not be written can, when it is written later, remove a newer forget of the same fact made by another process. A busy lock at the wrong moment can leave a finished fact queued; it is taken again after 10 minutes. A session Crystal can then, or after a kill, be stored twice. While the lock is busy before the old ledger is imported, the ledger reads as empty, with a warning. A queued fact holding half a surrogate pair cannot be queued, and takes its group with it.
  - If the disk is full, a new batch is kept in memory and the queue is not rewritten again for 1, 5, then 15 minutes.
  - The import of the old plaintext queue will be removed in Hermes 2.9.0. Lines it cannot use are kept sealed.
  - The queue is now bounded: 500 batches and 8 MiB; the oldest are dropped with a warning. Before, it had no limit.
  - State files are 0600. A state directory the client creates is 0700; an existing one keeps its mode.
### Added

- **`totalreclaw doctor` says whether the connection to the relay can be post-quantum (#925).** Its first line reports whether the interpreter's OpenSSL (3.5 or newer) can offer `X25519MLKEM768`; the connection uses it only if the relay offers it too. On an older OpenSSL the client also logs one INFO line per process (`TOTALRECLAW_TLS_NOTICE=0` silences it). An advisory: nothing is blocked and the exit code does not change. Guide: `docs/guides/hermes-setup.md`, "Post-quantum TLS".
- **`totalreclaw doctor` warns when the credentials file is plaintext (#924).** An agent with a shell or file tool can read it. It looks at every field that can hold a secret, and names older copies beside the file (`credentials.json.bak`, `.unreadable-<time>`) that hold one. The warning also says that the keychain or a secret provider does not fully protect against an agent that runs as your user. The exit code does not change.

### Changed

- **The recovery phrase is checked with core's `phrase_status` (#926).** A stored phrase with a wrong checksum, or with spacing that cannot be read, is refused with a fixed message. A stored phrase that works today derives the same keys and address. `totalreclaw doctor` and `totalreclaw_status` warn when a working phrase is not in its standard form. When a stored phrase is refused, the Hermes plugin still loads: its tools say why, pairing can replace the account after you confirm it, and nothing is written over the file. Phrases you type or pair are put into standard form first (lower case, single spaces), and 12, 15, 18, 21 and 24 words are accepted. The automatic move to a key bundle stays off for a phrase that is not in standard form. Needs a `totalreclaw-core` with `phrase_status` (the first release after 2.8.0rc3).
- **Pairing and setup decide by the credentials file (#926).** A stored phrase, key bundle or keychain marker counts as an account even when it cannot be loaded: `totalreclaw_pair` then needs `replace`, and pairing and `hermes setup` keep a copy of the old file before they write over it. The setup function keeps a stored phrase text whose standard form is the entered phrase.
- **A stored phrase or key bundle that cannot be used no longer stops the plugin (#926).** The plugin loads unconfigured, says why, and pairing can replace it. Entering a stored phrase again keeps the stored text, also when it is in the OS keychain.
- **More of the complete forget (#934).** A memory that is still being saved can be forgotten. `totalreclaw_pin` and `totalreclaw_unpin` report a refusal as an error. Forgetting a session summary stays within one batch and lists what is left. The result says when the forget list is full, and is not complete while that list cannot be read. A large vault needs much less memory.
- **`totalreclaw_forget` removes more than one row (#934).** It reads the whole vault once and, in one atomic batch, removes the memory, its exact copies and the parts of session summaries that state it. The result says what is left (`complete`, `reason`, `remaining`, `similar`, `rewritten`, `writes_used`, `user_note`, `next_step`) instead of only `deleted`. A forget can use up to 15 units of the monthly allowance. If the vault cannot be read, nothing is removed. An unknown id now answers "Memory not found" instead of writing a tombstone. New `TotalReclaw.complete_forget()`; `TotalReclaw.forget()` still removes one row and is what a replacement uses. pin, unpin, retype and set_scope refuse a memory that is being forgotten. An edit of Hermes' built-in memory still removes one row. A write under way that holds the content is stopped if it was not sent yet; if it was sent and there is no answer, the result is `write_unknown`. One forget runs at a time per account.

### Fixed

- **A note the extractor inferred about the user no longer replaces a fact the user said (internal#928).** In the Hermes 2.7.0rc8 QA the extractor filed the assistant's answer to a question as two inferred goal notes. The same-fact judge called the first one a SUPERSET of the stored "User is building Tidewater's carbon-accounting dashboard." (cosine 0.72), which made it an update of that fact; the second ("User plans to write and test a rollback plan for the dashboard's Postgres-to-ClickHouse migration …") replaced the first inside the batch and inherited the update. The user's fact was deleted by a text that no longer says what the user does. The guard beside the pin guard refused the assistant's own words, but not an inference. The second question of #1019 runs only for an `UPDATE` verdict, so a `SUPERSET` verdict deleted on one model answer.
  - `_protected_target_reason` gets a rule for a candidate with any source other than `user` (inferred, assistant, external, derived): it does not replace a stored fact whose source is `user` (`reason=inferred_source`). It is stored next to it. When the stored fact's source cannot be read, the stored fact stays as well (`reason=target_source_unknown`), as with an unreadable pin state.
  - It holds for a judged supersede, for a batch fact the note would replace (a fact the user said in the same batch is kept, and the stored fact such a batch fact was updating is not tombstoned by the note), for an UPDATE or DELETE the extractor proposes itself, and for a queued UPDATE drained later.
  - A note the user said (`source: user`) still replaces a fact the user said, and an inferred note still replaces a note that is not the user's words. A fact from before v1 reads as `user-inferred`, so it is not protected.
  - The stored fact's source is read by id, and only when an inferred note is about to replace something: one relay read, like the pin state (`operations.get_fact_source`, `TotalReclaw.get_fact_source`).
  - Replayed on the rc8 run: the rule keeps both facts for the supersede reported here and for one of the same shape at 14:46:42 (an inferred goal note had replaced a fact stored through `totalreclaw_remember`, which dropped its note about the card). The four supersedes whose new fact the user said, or whose old fact was an inferred note, do not change; for one more (14:46:06) the old fact's source is no longer readable.
  - Not covered: a wrong verdict on a note the user said, and the explicit `replaces` of `totalreclaw_remember`. The MCP poller and the OpenClaw plugin have none of the protected-target rules (Known Gaps).
  - Ids and reasons only in the log, counted in `protected=N`. Tests: `tests/test_auto_supersede_inferred_928.py`; the user's fact and the stored note of the run are its fixture (the first note was never stored, so its text is a stand-in).
  - Checked on the staging relay with this build: `get_fact_source` reads `user` and `user-inferred` from stored facts, and with a SUPERSET verdict an inferred note is stored next to the user's fact while a note the user said still replaces it.
- **Follow-ups to the confirmations (#1027).** A result that stores nothing (possible duplicate, or left to automatic extraction) keeps the answers already given, so they are not asked again. A yes to "this reads as a forget request" has its own question. One failing notice no longer loses the other, and no queue file is locked when there is none. A yes counts for 30 minutes from when it was given, also across new tokens, and ends with the save that used it. A text that the sensitive-data check did not allow is never left to automatic extraction. The note about a memory that could not be removed leaves the queue only at the take after the one that told it, so a restart in between tells it again.
- **A save that did not get an answer is checked against the forgotten list before it is sent again (#934).**
- **A forget also removes the memory from the local decision log (#1020)**, also for a memory that was already replaced.
- **More forget fixes (#934).** A memory that ends in half an emoji can be forgotten. One unreadable entry in the forgotten list no longer switches the check off for the others. A summary that is still being saved is not reported as "not found" by a second forget. The answer never names the forgotten text as "not stored", lists each memory once, and says how many old entries a full forgotten list (500) drops.
- **A forgotten fact restated inside a longer sentence is not stored again.** Automatic extraction asked the same-fact judge only when the whole sentence was close to the forgotten fact, so "starts the day with a flat white and was comparing coffee prices" passed. Each part of the sentence is now compared too, and the judge reads the whole sentence. A question about a forgotten fact that gets no answer is asked once more. Known limits: as before, the rest of such a sentence is not stored either, and sentences in languages other than English are split at commas only.
- **Automatic extraction works with current Claude models ([#917](https://github.com/graphprotocol/totalreclaw/issues/917)).** With the Anthropic API format, every model gets the same rule (there is no list of models, so this also covers Anthropic-compatible third-party endpoints): no `temperature` and no `thinking` field is sent, and `max_tokens` is at least 16,000 (a model that answers 400 to that is asked once more with the old limit), because current models think before they answer and thinking counts toward that limit. A reply cut off at the limit is asked once more with twice the limit, never with the same request. A reply that is cut off at the limit is now a warning in the log (model and limit, no memory text) and counts as a failed call, so the messages are kept for another try, at most twice (an upstream outage keeps 5). It is not treated as an outage: when queued conversations are processed, the others still go ahead and are not charged an attempt. With an OpenAI-format API, `temperature` is also left out for models whose name contains "claude" and for OpenAI reasoning models (`o*`, `gpt-5*`). Without `temperature: 0` the model's wording can differ more between runs; the store-time near-duplicate check covers this. A `stop_reason` of `model_context_window_exceeded` is the same error. A `refusal` is logged as one warning with that reason code; the answer is handled as before. On an OpenAI-format API (OpenRouter), a model whose name contains "claude" gets the same 16,000 minimum, and `finish_reason: "length"` is a failed call. If the higher limit gets a 402 (not enough credit for it), the request is sent once more with the old limit.
- **Several confirmations on one save now end (#1027).** A save that needed the question about a pinned memory and also the question about sensitive or forgotten content went round in circles. Each question's `confirm_token` now carries the answers already given. Each answer covers only what its own question named.
- **A forgotten memory that could not be removed is reported (#1027).** After five tries the client wrote only a log line. The agent is now told once, at the next turn, with the memory id.
- **A `USER.md` edit that changes only punctuation, case or spaces no longer removes a similar memory.** The same holds for `MEMORY.md`.
- **Every Hermes write path now checks the forgotten list directly before it writes (#934).** Auto-extraction, queued writes, session summaries, imports, the built-in memory copy, internal notes, recrystallize and `totalreclaw_remember`. A session summary is cleaned first. A note about a forget request is not stored. Internal writes never take an entry off the forgotten list. Recrystallize does not touch a session that holds a matching fact, and lists it by id, also in the dry run; the other sessions run. A queued fact that is already on chain is removed only when it restates a forgotten one. Forgetting itself still removes one memory. Needs a `totalreclaw-core` with the #934 functions: with an older one the client does not load. The import summary counts these facts with the ones already stored.
- **When a text holds more than three forgotten facts, the question says how many (#934).** The answer lists one of them and `restates_total`; a yes takes only the listed one off the forgotten list.
- **An explicit save asks before it stores a forgotten fact that sits inside a longer text (#934).** A save that reads as a forget request now says why nothing was stored, and can be confirmed in a later turn. A queued fact that already reached the chain is compared by meaning too.
- **A new memory no longer erases a different one as often.** When the same-fact judge said a new fact updates a stored one, the stored one was deleted. In test conversations about one in four of those were two separate facts ("uses the Calm app" and "plans to try Headspace"). The client now asks the LLM a second question before it deletes: did this change, or are these two facts? If they are two facts, both are kept.
  - Measured on 338 pairs the judge or a person had marked as an update, with GLM-5.3-flash and Claude Haiku 4.5: it stops 50 of 68 wrong deletions with either model. It also blocks 4 (GLM) or 10 (Haiku) of 220 correct ones, which leaves the old and the new fact side by side.
  - One more short LLM call per update: at most 4 per cycle, next to the 8 judge calls and inside the same 20 seconds. Without a clear answer the fact is replaced, as before. `TOTALRECLAW_SAME_FACT_JUDGE=off` turns this off with the judge.
  - The cycle summary line shows `kept-both=N` when it happened, and `unchecked=N` for replacements made without the question because a limit was reached.
  - Not covered: a new fact that says most of an old one but leaves out a detail still replaces it.
- **A fact such as "User wants removal of the asbestos roof" is no longer refused as a forget request (#934).** "Removal / deletion / erasure of" now counts only when the same sentence names a memory, in core and in the Python copy. "Entries" also counts as such a word, and "stored" alone does not ("removal of the stored procedure").

### Changed

- **A recall makes fewer relay requests (#936).** The relay counts one read per HTTP request (1,000 an hour per account). Recall sent one request per chunk of five trapdoors; it now sends up to six chunks as aliased sub-queries of one request (`SEARCH_SUBQUERIES_PER_REQUEST`). Each sub-query keeps its own `first`, order and filter, so the candidates and their order are unchanged. If a grouped request fails for any reason but a refusal, or its answer is incomplete, it is dropped and its chunks are asked one by one, once. A quota or rate-limit refusal is not retried. After one failed group, the rest of that search is sent as single chunks, and the recent-memories query goes out with the first of them. If none of the first group's chunks answers, no other chunk is asked: the recent memories are used if that query answers, else the search stops with an error. In a full outage a search takes about as long as before (about 50 s at the relay's 25 s timeout). The write gate, the dedup context and the built-in memory lookup use the same search. A forget no longer polls the subgraph at time zero, when the just-sent tombstone cannot be indexed yet; every later poll happens at the same time. A forget of a fact that has no row now gives up after three answers without it; a poll that fails no longer counts towards those three.
- **Import privacy notice corrected (#927).** The notice no longer says TotalReclaw never sees plaintext. It says that the conversations go in cleartext to the LLM provider set up for extraction, and that this provider can read them. Text only.

- **Import plan gate uses core `import_tier_gate` and fails closed (#911).** `totalreclaw_import_from` and `totalreclaw_import_batch` now share one check (`totalreclaw.import_gate`). It calls core `import_tier_gate` when the installed `totalreclaw-core` has it, and otherwise runs a local copy with the same rules (pinned by `tests/parity/fixtures/import-gate-v1.json`). Behaviour change: if the billing check fails, the import is now **blocked** with `reason: "tier_unknown"` and a "try again" message. Before, it was let through. Import is Pro-only on the managed service, and Hermes always uses the managed service. The block message no longer hard-codes a price (prices come from Stripe).

### Fixed

- **A new event loop no longer gets the HTTP client of a loop that ended.** The relay client cached its `httpx.AsyncClient` by `id(loop)`. A short-lived loop can end and a new one can get the same id, and every request on it then failed with `Event loop is closed`. The cache is now keyed by the loop itself and drops closed loops. `close()` closes only the running loop's client. A client assigned outside any loop is used by every loop. Connections are now kept open only on the client's own background loop: a call on a short-lived thread whose loop is never closed (Hermes tool threads) left its connection open, and after some hundred calls the process could fail with `Too many open files`. Test: `tests/test_relay_client_per_loop.py`.
- A blocked redirect during an import download names the host only, not the full address.
- **Logs no longer contain memory text.** Extraction, import, pending-queue and `totalreclaw_remember` log lines printed the start of a memory, of the model's reply or of a chat title. They now log counts, reasons and ids. Embedding, decrypt and provider errors are logged by class, HTTP status and error code, not by their text, and import errors and warnings name a chunk or conversation by its number.
- **The reason of a memory is checked against what was forgotten (#934).** An automatic write stores the fact without a forgotten reason; `totalreclaw_remember` asks first. One yes now releases every forgotten fact the text restates, and no other. A save that asks no question releases nothing: before, a new fact that only held every word of a forgotten one ("My sister is vegetarian") removed that entry without asking.
- **Checks on more of what is written (#934).** An entity name or role that holds forgotten text is not stored or keyed. A text that is both sensitive and forgotten is stored after both confirmations. `totalreclaw_remember` checks once more right before it sends, so a forget made while it runs stops it. `totalreclaw_debrief` says when the summary was dropped because of a forget or sensitive data. The recrystallize report says how many facts of a stopped session were already written.
- **A refused removal of a queued, forgotten fact is retried (#934).** It is tried at five drains at most, then given up with a warning. When a queued fact reached the chain, restates a forgotten one and cannot be tombstoned, its entry stays queued for the next drain, and the memory it was meant to replace is not removed.
- **A forget that works also names a half-related memory it stopped (#934).** A memory that was being saved and held the forgotten content and something else is listed in `not_stored`. A server that repeats a page of the vault no longer keeps the forget reading for ever.
- **A forget that fails says what it kept from being stored (#934).** `not_stored` names a memory that was being saved at the same time. A short page no longer ends the vault read.
- **A forget also sees the writes of a large batch (#934).** Writes that wait or are under way are no longer dropped from memory by the entry limit, and their reason and entities are checked too.
- **A forgotten fact is not copied or written back (#934).** pin, unpin, retype and set_scope refuse a memory that holds one. A forgotten summary takes its finished copies with it, a rewritten summary also loses facts forgotten earlier, and a stored copy counts only for the same session.
- **Pin, unpin, retype and set-scope keep the original `created_at` (#954).** They stamped the memory with the time of the change, and retype and set-scope dropped `expires_at` and `agent_name`. All three are kept, and a memory without an agent name stays without one. The new row's public outer timestamp is the old row's `createdAt` from the subgraph, never the date in the encrypted blob. Retype no longer turns a pre-v1 preference, episode or summary into a claim. Rewrites of v1 memories without `schema_version` keep all their fields, and `embedding_model_id` is kept.
- **Error messages never contain any part of the recovery phrase (#926).** Every call that receives the phrase now raises a fixed message in place of the library's own. The same phrases are accepted and give the same addresses. Error messages, logs, printed text and object printouts also leave out the contents of credential files and pairing payloads; a file that is not UTF-8 is reported as corrupt. Logs name only the error class where an error could carry such contents, and the local pair page gets a fixed `completion_failed`. A credentials file that cannot be read (not UTF-8, or not JSON) is copied to `credentials.json.unreadable-<time>` before anything writes over it; if the copy fails, nothing is written.
- **A tool write no longer makes a background write fail and lose its memories (#989).** The one-write-per-account lock was an `asyncio.Lock`, which works on one event loop only, but Hermes tool calls and background writes (extraction, retry queue, session summaries) run on different loops. A write on one loop could fail with `RuntimeError: ... is bound to a different event loop` (the facts were then not queued), or not be woken and time out. The lock now works across loops. A write that cannot get it in time raises `AccountBusyError`, so its facts are queued. A new write stands back briefly for one that is already waiting. Tests: `tests/test_write_lock_two_loops.py`.
- **A correction never reuses a stored memory.** When `totalreclaw_remember` with `replaces`, or an edit of `USER.md` / `MEMORY.md`, finds its new text stored already, it now writes a fresh copy, confirms it and then removes the old memory. The stored one may have its own removal on the way (a user going back to an earlier value), and reusing it could leave neither. A repeat of the same correction in the same process uses the copy it wrote, so retries do not pile up; after a restart it writes one more. While a removal keeps failing, one extra copy is left for each restart, and also after each 15 minutes in one process; with more than 3 identical copies a later edit removes none of them. The copy is used again for as long as a recent write is remembered (15 minutes); one that was removed elsewhere is written again. After a removal that failed in a `USER.md` edit, going back to the earlier text stores it again. An unconfirmed correction now also says that it may not have been saved. Known limits: a removal counts as done when the bundler accepts it; a quota refusal of a removal during re-crystallization is reported as a failure, not as paused. If a write is not confirmed for a long time, each repeat can store one more copy; nothing is lost.
- **A removal that was not written is no longer silent or counted as done.** A tombstone can fail without raising, for example while another write holds the account. It now logs one warning with the error class and the fact id. A queued UPDATE does not count it as done, and recrystallize stops without checkpointing that id, so a resume tries it again. There is no automatic retry elsewhere: the old memory stays until it is removed again.
- **A replacement removes the old fact only after the new one is confirmed (#887).** `totalreclaw_remember` with `replaces` and an edit of Hermes' built-in memory (`USER.md` / `MEMORY.md`) could remove the old fact while the new one was still unconfirmed, and lose both if it was dropped. Both now wait until the new write executed on-chain (`client.remember(confirm="executed")`, new). If it is not confirmed, the old fact stays and the mirror tries again at the next pass. The auto-extraction UPDATE already waited for the batch receipt; a test now pins it. If the process stops between the two steps, both facts stay.
- **An edit of Hermes' built-in memory no longer removes a pinned memory (#886).** The pinned fact is kept, the new line is stored as its own fact, and the conflict is logged with the fact id. A fact that cannot be decrypted is kept the same way. If the old fact is not indexed yet or a read fails, nothing is removed and the next reconcile pass tries again (for a fact the vault does not return: 5 tries per process, then the id is logged). The mirror now also finds the old fact among this process's recent writes, so two quick edits no longer leave the first text behind. Tests: `tests/test_replace_keeps_old_887_886.py`.
- **A `USER.md` edit can no longer remove the old memory without storing the new one.** A new line that restates a forgotten memory is not stored; before, the old memory was removed anyway. It is now kept, and not tried again. A recent write now matches the old line by exact text only, so a newer, similar memory is not taken for it. After an unconfirmed `replaces`, the answer names the old id, and repeating the call once the new memory shows up removes it. Logs about facts that were not stored no longer include the memory text. A replacement that the caller was told is unconfirmed is no longer sent again in the background, so repeating the call cannot write it twice. A repeat before it lands says unconfirmed and that the old memory was kept. An edited line that is blocked (sensitive text) is not retried at every session. Exact matching keeps symbols, so "C#" and "C++" stay different.

- **The pairing-QR test checks structure instead of a byte snapshot.** `tests/test_pair_qr.py` no longer pins one `qrcode` version's output, so qrcode 8.3's new mask choice (same URL, different but valid pattern) no longer fails CI. No package change.

- **The agent forgets a memory only when the user asks (internal#866).** In the Hermes 2.7.0rc5 QA the model forgot a user-stated fact on its own ("stale record") after the user named a different car. The `totalreclaw_forget` schema description and the Hermes SKILL.md now say, with MUST / NEVER wording: call forget only when the user asks to forget, delete or remove a memory; when the user corrects or contradicts a stored memory, never forget the old one, call `totalreclaw_remember` with `replaces=<old fact id>` (history is kept) or leave it to auto-extraction; if unsure, ask. The pinned-memory confirmation text is unchanged. Agent-facing text only, no behaviour change in code. Tests: `tests/test_skill_md_pin_semantics.py`.

- **A running client re-reads the DataEdge address after the relay refuses to sponsor a write (internal#871).** After a DataEdge switch a gateway kept the address it read at start and every write failed until a restart (staging, 2026-12-03: 70 minutes, auto-extracted facts dropped). The relay refuses such a write at the sponsor stage, before anything is sent (`data.reason == "sponsorship_call_not_allowed"`). On that error the client now re-reads `/v1/billing/status` (never cached), stores the new `data_edge_address` on the client (the Hermes shared state holds that client, so every later write uses it), and, if it differs from the address used, rebuilds the same write (same payloads, same fact ids; nothing was sent, so no nonce is pinned) against the new target and retries once. Single writes, batches, tombstones and pin / retype writes all go through `userop._submit_userop`, so all are covered. The same address, a failed re-read or a bad address keeps the original error. At most one re-read per write call and one per 60 s per process (a concurrent write that finds the client already updated just uses the new address). One WARNING logs the old and new address. With `TOTALRECLAW_DATA_EDGE_ADDRESS` set nothing is re-read and the error says the override may name a retired DataEdge. Keys, signing, paymaster call order, UserOp fields and the protobuf payload are unchanged; only the call target changes. Tests: `tests/test_data_edge_refresh_871.py` (the fake world in `tests/fakes/fake_erc4337.py` gained `allowed_data_edge`).

- **Staging E2E for fact ids on DataEdge V1 and V2 (verifies the fact-ids entry under 2.7.0).** No product code. `python/tests/e2e/fact_ids_staging_e2e.py` drives the real client and the Hermes tools against the staging relay with a throwaway account: every flow that names a fact by id, with the bare payload id and with the `<sender>:<payload id>` form, a missing or foreign id that must change nothing, and a forget that is confirmed only by an inactive row. It refuses to write unless billing resolves a staging DataEdge. `fact_ids_staging_e2e_dry_run.py` next to it runs the same script offline on the in-memory DataEdge (`tests/fakes/fake_dataedge.py`), with a stub embedding or with the real model from the local cache. First run on staging V1: 96 of 96 checks (2026-12-03). The run on V2 follows the relay switch. Also fixes a stale assertion in `tests/test_staging_integration.py`: `forget` has returned a mapping since #768, so `is True` failed every successful forget.

- **The curated-facts ledger skips entries whose time is non-finite or overflows (internal#847 follow-up).** A JSON integer `at` with hundreds of digits made `float()` raise `OverflowError` out of `curated_at()` / `record()`, and `1e999` / `-1e999` parsed to infinity (protected forever / never protected). Such entries are now skipped like any other malformed one. Tests: `tests/test_curated_guard_rc4.py`.

- **A fact the user just curated is no longer superseded by the auto path (internal#847).** In the Hermes 2.7.0rc4 QA (H11) the user retyped a memory, then asked for a scope change; the next extraction cycle read that request as a fact and the judge called it an UPDATE of the curated fact, which vanished from export and recall. `totalreclaw_retype`, `set_scope`, `pin`, `unpin` and a `totalreclaw_remember` with `replaces` now record the new fact id in a small ledger (`<state dir>/curated-facts.json`: ids, times and operation names only, never text; 24 h TTL, at most 512 entries, written under an `fcntl.flock` and replaced atomically with mode 0600). A new first rule `user_curated` in `_protected_target_reason` refuses a judged supersede, an extractor UPDATE or DELETE and a queued-UPDATE tombstone of such a fact for 2 h, and also when the fact was curated at or after the turn being extracted (a drain deferred past the 2 h window; 60 s slack). An unreadable ledger fails closed (one WARNING per process). A plain explicit remember is not recorded, so the judge can still update facts the chat model stored itself. The refused supersede stores the candidate as new, logs `reason=user_curated` and counts in `protected=N`. Tests: `tests/test_curated_guard_rc4.py`.

- **Clearer `next_step` text for sensitive-data overrides (internal#848).** The agent-facing `next_step` of the sensitive block notice now says to show the user the exact text sent, to store only that exact text after a later-turn confirmation, never a paraphrase or description, and never to claim it was stored while `stored` is false. A rejected redeem (`allow_sensitive` with a bad token) still mints a token for the new text, but the notice now carries `confirm_rejected: "<reason>"`, and `value_mismatch` / `same_turn` get their own `next_step` (the earlier token stays valid for the earlier text). The user-facing `message` is unchanged. Tests: `tests/test_override_notices_rc4.py`.

- **A forced remember no longer logs a misleading `write gate: action=confirm` line (rc4 report Finding #3).** The pin probe that follows a `force=true` write is not the gate's decision, so it no longer logs through `check_store` (new `log_decision` keyword). When the probe finds a non-pinned near duplicate the tool logs `totalreclaw_remember force=true: near-duplicate check skipped by the caller (kind=..., sim=...)`. Behaviour is unchanged. Tests: `tests/test_override_notices_rc4.py`.

- **A padded restatement of a forgotten fact no longer gets past the forget check (internal#833).** A compound such as "User doesn't eat meat. At their usual Indian restaurant near Bolhão (Porto), ..." diluted the whole-text similarity and carried names that switch the paraphrase rule off, so the agent's own `totalreclaw_remember` stored it and auto-extraction could too. The check now also runs on each sentence of the text (new `forget_guard.check_units` and `match_forgotten_units`; whole text first, sentences embedded only when needed, at most 4). The explicit remember path, which used rules only, also asks the same-fact judge about the whole text and the sentences when the judge is on and the rules found nothing (at most 2 LLM calls per remember, fails open). The auto-extraction path judges each sentence with the same budget and falls back to the rules if the judge fails; the skip log says `unit`. When the user confirms a restatement, the matched ledger entry is released by id (`ForgetLedger.release_ids`), so a judge or sentence match no longer leaves the entry behind to block later extraction. No change to the ledger file format or key, and no new user-facing text. Tests: `tests/test_forget_compound_833.py`.

- **A late queued batch no longer supersedes newer facts (internal#834).** A batch that waited in the pending-extract queue was extracted hours later, and the same-fact judge read its text as an UPDATE of the newer facts stored meanwhile, tombstoning them. Queue records now carry `source_at` (when the conversation was said; older records fall back to `queued_at`), kept unchanged through every re-journal and requeue. Facts of a drained batch are stored with `created_at` = that time. When the judge reads a drained fact as UPDATE, NEGATION or SUPERSET of a stored fact that is newer than the turn (60 s slack), the drained fact is skipped (`Judge: stale fact skipped; ...`) and the stored fact is kept. The auto-extract summary line gains `stale-skipped=N` at its end, only when N is above 0. The live path is unchanged. Recall, recent-fact and ledger candidates now carry `created_at`; the recent-write ledger records a drained fact at its turn time, and an UPDATE or DELETE the extractor proposes against a fact newer than the turn is demoted (UPDATE becomes ADD) or dropped. Tests: `tests/test_hermes_queue_source_time_834.py`. End-to-end verification is the Hermes QA on the next RC (the H17/H18 Miso chain with reads paused or a queue backlog).

- **The pending-extract queue is drained by a background worker (internal#835).** Almost every one-shot session queued its extraction (the finalize budget is shorter than an extraction), and the session-start drain could only run about one batch in the same budget, so the queue grew to dozens of batches and facts were extracted hours late (and blocked the first turn). One daemon thread per process now takes the queue one batch at a time, on its own state (never the live session's buffer), started at session start and after a finalize journals a batch. It waits while relay reads are paused or backed off, leaves at least 5 s between batches (`TOTALRECLAW_PENDING_DRAIN_GAP_SECONDS`), logs `pending-extract: drained 1, N left, oldest Mm`, and exits when the queue is empty. Extraction is serialised with live auto-extraction by a process-wide lock. The queue file is read and rewritten under an `fcntl.flock`, so a gateway and CLI processes can share it; delivery stays at-least-once. The "caught up on auto-extraction for N message(s)" note is unchanged and is set on the live session by the worker. `TOTALRECLAW_PENDING_DRAIN_WORKER=off` restores the inline session-start drain. A live auto-extraction waits at most 2 s (`TOTALRECLAW_LIVE_EXTRACT_LOCK_TIMEOUT_SECONDS`) for a worker batch and then defers to its next cycle; the worker starts no batch within 20 s of live activity (`TOTALRECLAW_PENDING_DRAIN_ACTIVE_WINDOW_SECONDS`), retries a batch that was queued again after 60 s (`TOTALRECLAW_PENDING_DRAIN_RETRY_SECONDS`, at most 5 times per run), and a drained batch's session tag is applied per call chain (`RelayClient.session_override`) so it never leaks into concurrent writes of the live session. Tests: `tests/test_hermes_drain_worker_835.py`. End-to-end verification is the Hermes QA on the next RC (many one-shot sessions with a queue backlog; first-turn latency; no `on_session_start` timeouts).

- **An assistant-sourced or payload-dropping fact no longer supersedes a stored fact on the auto path (internal#842).** In the Hermes 2.7.0rc3 QA an assistant-sourced recall echo with no IBAN digits superseded the user's explicitly confirmed IBAN fact, and the vault ended with no IBAN. One guard now sits beside the pin guard (`_protected_target_reason`) with three rules, first match wins: the target text is one the pii filter does not allow (a filter failure counts as sensitive); the new fact is assistant-sourced; or a judge SUPERSET leaves out a run of 3 or more digits that the old fact has. It applies to a judged supersede, to a target inherited when a fact replaces a pending UPDATE, and to an UPDATE or DELETE the extractor proposes (live and drained batches; UPDATE becomes ADD, DELETE becomes NOOP). A refused supersede stores the new fact as a plain ADD and logs `Judge: supersede of <id> not applied (reason=...)`, ids and reasons only. The auto-extract summary line gains `protected=N` at its end, only when N is above 0. The explicit remember path, the forget guard, the pin guard and the judge prompt are unchanged. Tests: `tests/test_auto_supersede_guards_rc3.py`.

## [2.7.0] - unreleased

### Added

- **Fact ids on DataEdge V1 and V2.** The V2 subgraph keys a fact by `<sender>:<payload id>`. Every path now works on both versions: raw subgraph ids stay in query code, and recall, export, tools, ledgers, caches, confirmation tokens, pin feedback, recrystallize checkpoints and writes use the payload id. Either form is accepted as input (any address case). New `TotalReclaw.payload_fact_id`. Needs `totalreclaw-core>=2.8.0rc2` (the floor is now `>=2.8.0rc3` for the query stop-word filter).
  - **Safety:** a fact the subgraph does not return is no longer read as "not pinned": `get_fact_pin_status` raises `FactNotFoundError`, auto-extraction drops a DELETE and stores an UPDATE without a tombstone, and the pin-checked tools change nothing. Exception: `totalreclaw_forget` of a fact this process stored in the last 15 minutes.
  - **Safety:** an id of another account is refused before any write.
  - **Safety:** a forget is confirmed only by an inactive row, never by a missing one. An unconfirmed forget returns `partial: true`. `confirm_indexed` now requires `owner` (the Smart Account).
  - **Safety:** recrystallize stops, and forgets no further old facts, when a rewritten fact is missing or not yet indexed, also on resume. It ignored that result before.
  - **Safety:** an id of another account is refused before any write, also by `confirm_indexed`.
  - Read-after-write polls back off (1, 2, 4, 8 s ... within the same 30 s budget), and a forget whose fact never shows a row gives up after 3 polls. recrystallize confirms its rewritten facts with one query per poll for up to 50 facts.
  - A forget of a fact this process wrote in the last 15 minutes, not yet indexed, still goes into the forget ledger, from the text of that write.
  - Known effects. While the relay switches from V1 to V2, facts written under V1 are missing from reads: a forget of one returns `partial: true`, and an auto-extraction UPDATE of one is stored as a new fact without a tombstone. The same-fact judge's supersede of a fact that is not indexed yet is stored as a new fact (a possible duplicate), because its pin state cannot be read.
  - Release: the floor is `totalreclaw-core>=2.9.0rc1` (#945). Raise it to `>=2.9.0` before a stable `totalreclaw` release.

- **The same-fact judge now decides close matches on auto-extraction and the forget guard (internal plan 2026-12-01, phase P1).** The extraction LLM the client already uses answers one question per close pair: same, subset, superset, update, negation, related or unrelated. Core's contract maps the answer to an action. On auto-extraction (turn, compaction, session end, idle) the judge replaces the two silent cosine skips: a restatement is skipped, an update of a stored fact is stored and the old fact is tombstoned through the existing UPDATE path, added detail replaces the shorter earlier fact of the same batch, and a different fact is stored. The judge sees facts at cosine 0.64 and above, at most 2 pairs per fact; pinned facts are never judged or replaced. The forget guard judges forgotten entries at cosine 0.63 and above; an UPDATE of a forgotten slot is stored. When the judge gets no answer (no LLM, timeout, bad reply, budget used up) today's rules decide. Limits per cycle: 8 s per call, 20 s in total, 8 calls, 4 in parallel; temperature 0, 2000 output tokens. The cycle summary line gains `judged=N superseded=M fallback=K`. Logs carry relations, cosines, actions and ids, never fact or forgotten text. `TOTALRECLAW_SAME_FACT_JUDGE=off` (QA and incidents) turns it off. `deduplicate_facts_by_embedding` compares nothing while the judge is on (`judge_active`). The mirror, reconcile, retry-queue drain, debrief and import are unchanged. Tests: `tests/test_same_fact_judge_p1.py`.

- **`totalreclaw_remember` takes `replaces=<fact_id>`.** The agent updates one stored memory in a single call: the new text is stored, then the old memory is tombstoned (not a user forget, so the forget ledger gets nothing). The id must be an active memory of this account (an unknown, another account's or an inactive id gets the same error and nothing is written). A pinned target needs the user's confirmation first (its own `pinned_replace` confirmation, message "This memory is pinned. Replace it anyway?", same token and later-turn rule as the other pinned confirmations). The named fact is left out of the duplicate gate, so a near duplicate of it is stored. The `possible_duplicate` reason now names the stored text and the id and offers `replaces`, `force=true` or doing nothing. New client method `get_fact_state`.

- **Pure-Python same-fact judge contract (`totalreclaw.same_fact_judge`).** Python port of core's new same-fact judge functions (`judge_prompt`, `parse_judge_answer`, `plan_judged_write`, `resolve_judged_write`, `plan_forget_judge`, `resolve_forget_judge`), used when the installed `totalreclaw_core` lacks them; same answers, checked against the shared fixture `tests/parity/fixtures/same-fact-judge-v1.json` (`tests/test_same_fact_judge_parity.py`, core and fallback). Not wired into any write path yet.

- **The pair page now shows the paired account's plan (totalreclaw-relay#79).** After a relay pairing completes, the ack to the relay carries the paired Smart Account address (`wallet_address`), so the relay can show the tier, monthly usage and an upgrade button on the "You're all set" screen. The address is resolved in parallel with writing credentials and waited for at most 3 s (`WALLET_RESOLVE_TIMEOUT_S`); a bundle pairing uses the bundle's `account.smart_account`. It is sent only when pairing completed (`state == "active"`). If the lookup fails or is slow, the ack is unchanged and the page looks as before. The lookup never falls back to the EOA (new `client.derive_smart_account_address_strict`). Wired in the Hermes pair tool and the pair sidecar. Tests: `tests/test_pair_remote_client.py`, `tests/test_pair_completion_bundle.py`; `tests/conftest.py` stubs the RPC for every test.

### Changed

- **Search queries no longer build word trapdoors for English stop words (internal plan 2026-12-01, phase P2).** `search_facts` (and so `client.recall`, the write gate and the same-fact judge, which all search through it) now calls the new `crypto.generate_query_blind_indices`, which drops stop words such as "the", "what" and "my" before hashing. Stop-word trapdoors matched a large share of the vault and filled the candidate page, so rare-word rows fell off the end. A query made only of stop words keeps today's trapdoors. Writes are unchanged: `generate_blind_indices` still indexes every word, so no migration is needed. The floor moves to `totalreclaw-core>=2.8.0rc3,<3.0.0`; there is no fallback to the unfiltered function. Tests: `tests/test_query_stop_words.py`.

- **An explicit `totalreclaw_remember` that restates a forgotten fact now asks the user first (internal#715).** The forget ledger already kept auto-extraction from re-creating a forgotten fact, but the agent could bring one back with its own `remember`. When the text matches a ledger entry (same matching as the forget guard, including the paraphrase rules), the tool stores nothing and returns `confirmation_required: "restates_forgotten"`, the ledger `fact_id`, a `message` for the user and a `confirm_token`. The text is stored only when the agent calls again with the same text and that token after a completed user turn (same token store and turn rule as the sensitive-data confirmation). Wrong, unknown, expired, reused and other-text tokens are refused with a fresh prompt. The USER.md mirror and internal bookkeeping writes never prompt; unrelated remembers are unchanged. Hermes SKILL.md and the `confirm_token` schema text tell the agent to ask. Tests: `tests/test_forget_sticks_605.py`. MCP and the parked OpenClaw plugin have no forget ledger, so they are not covered (see CLAUDE.md Known Gaps).

- **The agent must ask the user before it changes a pinned fact (internal#778).** In the 2.6.0 stable QA the agent unpinned, overwrote and forgot a pinned decision on its own. Now `totalreclaw_forget`, `totalreclaw_unpin`, `totalreclaw_retype`, `totalreclaw_set_scope`, and a `totalreclaw_remember` that restates a pinned fact (a near duplicate, also with `force=true`) return `confirmation_required: "pinned_<action>"` with a `message` for the user and a `confirm_token`, and change nothing. The action runs only when the agent calls again with the same arguments and that token after a completed user turn (same token store and turn rule as the sensitive-data confirmation). Tokens are single-use, expire after 30 minutes, and are bound to the action, the fact and, for retype / set_scope, the new value. The pin state is read before the change; if it cannot be read the tool reports the error and changes nothing. Unpinned facts, the USER.md mirror's forget, and an exact duplicate of a pinned fact (still just skipped) are unchanged. Hermes SKILL.md and the tool schemas tell the agent to ask. New `confirm_token` parameter on those four tools. Pinned-fact tokens use their own store (same turn counting), so they cannot evict a pending sensitive-data token; a remember token is also bound to the matched pinned fact. Tests: `tests/test_pinned_confirm_778.py`.

### Security

- **The local pair page now sends a strict Content-Security-Policy (script-src pinned by hash, Trusted Types on).** The page that takes the recovery phrase used `script-src 'unsafe-inline'` and `style-src 'unsafe-inline'`, so any future HTML or script injection bug would have run script next to the phrase. The page script is now a constant (per-request values - session id, api base, expiry, mode - travel as HTML-escaped `data-*` attributes on `<body>` and are validated by the script on boot), and the response carries `script-src 'sha256-...'; style-src 'sha256-...'` computed from the exact served text, plus `require-trusted-types-for 'script'; trusted-types 'none'` (the one `innerHTML` use became `replaceChildren()`) and the single inline `style=` attribute moved into the stylesheet. The page also gets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Resource-Policy: same-origin`, a `Permissions-Policy` and `no-transform` on `Cache-Control`. No visible text, crypto, key exchange or network call changed. Tests: `tests/test_pair_page.py`, `tests/test_pair_http.py`, and `tests/test_pair_page_csp_browser.py` (headless Chromium walk of the full flow with zero CSP violations).

### Fixed

- **Fewer duplicate memories from automatic saving, especially on a second device and in "what do you remember" turns.** The Hermes 2.7.0rc6 QA found copies of memories the user had already saved (a cat, a laptop, a cello). Three fixes. (1) Automatic saving now also checks the 6-hour view of the vault this process keeps (every explicit save and every recalled fact), not only the topical, just-written and newest facts, so an older original is found. The prompt text sent to the model is unchanged. (2) Every recall adds the facts it returns to that view, so a freshly set-up second device does not store echoes of facts it has just recalled. Forgotten facts and results without a vector are never added, and a fact the relay still lists after a forget is not added back. (3) When the assistant's own words restate a stored fact almost word for word (similarity 0.95 or higher, judged as a SUPERSET), the near-copy is no longer saved, including when the stored fact is one the user just retyped or re-scoped, or a sensitive one. This also covers an echo of a fact queued earlier in the same batch (the user's or the assistant's). The original is never replaced or deleted by such an echo. A restatement with real new detail (lower similarity) is still saved, and UPDATE and NEGATION (real corrections) still save. Logged by fact id only. Tests: `tests/test_auto_dedup_view_cache.py`.
- **The test suite no longer deletes or writes under the real `~/.totalreclaw`.** The suite deleted files under the real `~/.totalreclaw` (the curated-facts ledger: an autouse fixture ran before the fake HOME was set, and three credential-safety tests undid the HOME override with `monkeypatch.undo()`) and wrote import state there (`IMPORT_STATE_DIR` is bound at import). The fixture now runs after the HOME override, those tests use a scoped patch, and `IMPORT_STATE_DIR` points at the fake HOME in every test. A session guard records where the ledger resolves and `tests/test_no_real_home_touch.py` fails if any path is under the real `~/.totalreclaw`. Test-only change.

- **Background steps back off while relay reads fail (Hermes 2.7.0rc1 QA finding #3).** During a relay read outage (HTTP 5xx or a network error) every session-start drain, finalize extraction, auto-extraction and queued-store drain spent its time budget on failing reads before it deferred. A process-level backoff (`totalreclaw.read_backoff`) now starts at 60 s after a failed read, doubles on each failed probe up to 15 min, and resets on the first successful read. While it is active those steps take their existing deferral path at once, without a read attempt, and write one log line (for example `relay reads failing (HTTP 502); deferring session-start drain, backoff 120s, 3 batch(es) queued`, or `... deferring extraction, backoff 60s, 2 message(s) kept in the session buffer`; no fact text). 429 and quota errors keep the read pause and never set it; user recall keeps one attempt per call. No user-facing text.

- **The same-fact judge logs when its cap stops it.** When the cycle's call cap (8) or deadline (20 s) leaves pairs to the rules, one line per cycle is logged: `same-fact judge: cycle cap reached (reason=calls|deadline calls=N/M elapsed=Xs/20s judged=K); the remaining pairs are decided by the rules`. Counters only, never fact text. Tests: `tests/test_read_failure_backoff.py`.
- **A queued UPDATE now replaces the fact it was meant to replace (internal#804).** When the relay refused an extracted UPDATE for write quota, the retry queue stored it later as a plain ADD, so the old and the new value ("lives in Lisbon", "lives in Porto") both stayed active. The queued entry now keeps `existingFactId`. After the replacement is stored by the drain, the old fact is tombstoned with the live path's checks: a pinned fact, or one whose pin state cannot be read, is never tombstoned, and a fact the user already forgot is left alone. The old fact is left out of the drain's duplicate check, so the near duplicate is not dropped. The same tombstone runs when a queued entry that was re-queued as maybe-stored later resolves as stored. Entries queued by older versions have no field and drain as before. Tests: `tests/test_write_quota_747.py` (`TestQueuedUpdateTombstone`).
- **A Hermes memory mirror replace keeps the old fact whenever the new one is not stored (internal#803).** A mirrored edit of USER.md / MEMORY.md could forget the replaced fact although nothing was written: the F7 pending-duplicate check suppressed the new text, the text was blocked (agent self-directive, sensitive), or the write was sent but unconfirmed. `_mirror_remember` now counts only a write in the vault as stored ("already stored" and "forgotten" stay terminal), so the replace and the reconcile pass keep the old fact and retry later. The batched reconcile add no longer advances the snapshot for an F7-suppressed entry. When the store lands but the forget of the old fact fails, the snapshot no longer advances either, so the next pass retries the forget; the retry never returns the already stored new fact as the one to forget, so it cannot store a second copy. Tests: `tests/test_write_gate.py`, `tests/test_hermes_memory_reconcile.py`.

- **Hermes recall now shows the date of each memory (internal#806).** The subgraph sends `timestamp` as integer seconds in a string, but the client parsed it as ISO 8601. The parse failed, a bare `except` hid it, `created_at` stayed 0 and recall returned `"date": ""` (0 dates in 1,121 QA results). A new shared helper `totalreclaw.subgraph_time.parse_subgraph_timestamp` accepts an int, a float or a digit string (seconds, or milliseconds above 1e11), then ISO 8601 with or without `Z`, else 0.0. It catches only `ValueError`, `TypeError`, `OverflowError` and `OSError`, and returns 0.0 for anything at or below 0 or after year 3000 (both numeric and ISO input), so a garbage value cannot make `time.gmtime()` raise. Recall now prefers the per-fact `createdAt` (so imported memories show their real date) and falls back to the block `timestamp` when `createdAt` is missing, "0" or unparseable; export and the crystal recrystallize reader use the same helper. Behaviour change: `agent/contradiction.py` now sees real fact ages instead of "now", and core weights recency at 0.40 in contradiction scoring, so older facts score lower recency there (the designed behaviour). Recall ranking does not change. The recall-path debug logs (re-embed failure, query embed failure) no longer print fact or query text. Tests: `tests/test_subgraph_timestamp_806.py`; `tests/test_operations.py` fixtures now use the real integer shape.

- **Test tiers for the write-path fix (#646, #650).** No product code. Adds a local fault tier (`tests/integration_local/`: the real Python client against a real relay checkout and a throwaway Postgres, with a stub Pimlico bundler / paymaster / chain node; faults are drop, replacement by fee bump, 504 after accept, 429 without a JSON-RPC body, revert, slow inclusion, sponsor-stage AA25, mempool AA10 and a stuck predecessor; the asserts read the real `subscriptions` row and, on relay PR #87, `write_debits`) and a staging suite (`tests/e2e/userop_write_path_staging_e2e.py`) with an on-chain verifier and a #650 soak. Both generate throwaway recovery phrases in memory only: never printed, logged or written, handed to child processes over a stdin pipe, redacted from all output, with a temp-HOME scan that fails the run if three phrase words appear in any file. The staging script only talks to `api-staging`.

- **The first built-in memory reconcile writes its entries in one batched UserOp, not one write per entry (#646).** A first run with 15 `USER.md` / `MEMORY.md` entries made 15 single writes, each one waiting for the previous to land. Added entries now go through `hermes.tools.remember_many`: every entry runs the same steps as a single mirrored `remember` (PII screen, forget guard, settle-before-gate, the `exact_only` store-time gate, entity derivation), and the entries that need a write are stored together with `client.remember_batch` (one UserOp per target file and group of up to 15). The snapshot moves on per entry from the per-entry result: stored or already stored advances it, a failed, not-sent or not-yet-confirmed entry is retried next pass (an unconfirmed one is recorded in the write ledger first, so the next pass does not write it twice). Changed entries (an old entry edited into a new one) still use the single-entry path, because their old facts are forgotten after the new write. Tests: `tests/test_reconcile_batching_646.py`.
- **The first built-in memory reconcile writes its entries in one batched UserOp, not one write per entry (#646).** A first run with 15 `USER.md` / `MEMORY.md` entries made 15 single writes, each one waiting for the previous to land. Added entries now go through `hermes.tools.remember_many`: every entry runs the same steps as a single mirrored `remember` (PII screen, forget guard, settle-before-gate, the `exact_only` store-time gate, entity derivation), and the entries that need a write are stored together with `client.remember_batch` (one UserOp per target file and group of up to 15). The snapshot moves on per entry from the per-entry result: stored or already stored advances it, a failed, not-sent or not-yet-confirmed entry is retried next pass (an unconfirmed one is recorded in the write ledger first, so the next pass does not write it twice). An entry the gate, the PII filter or the forget guard stopped is counted as skipped, not added (the snapshot still moves on). Changed entries (an old entry edited into a new one) still use the single-entry path, because their old facts are forgotten after the new write. Tests: `tests/test_reconcile_batching_646.py`.

- **Callers treat "nothing sent" and "maybe stored" differently (#646, #650).** Merges together with the userop change (`fix/userop-write-path-646-650`); never release one without the other. Before this, a write that ended with an open fate (the op was sent, its outcome unknown) was handled like any failure: the drain re-queued it, `store_fact_batch` minted new fact ids, and the same facts could land on-chain twice, because the write gate only sees facts the subgraph has indexed (minutes of lag on staging) or the ledger recorded.
  - **Nothing sent** (`PredecessorPendingError`, `AccountBusyError`, `WriteDeadlineError`): auto-extraction now queues the chunk to the pending store as `not_sent` instead of logging "Fact not stored" and dropping it (it was dropped before); the session Crystal is queued the same way (like #749); the drain puts the entries back with no attempt counted (it used to count them and drop a fact after 5).
  - **Maybe stored** (`UserOpAmbiguousError`): the facts are recorded in the write ledger so the gate will not store them again, and queued as `maybe_stored` with the op's hashes (`maybe_op`: hashes, nonce, sent_block, fact_id; stored in the encrypted queue, older versions ignore the key). The drain resolves each op by hash before anything is written again: executed with success drops the entry, a reverted, dead or dropped op stores the fact normally, a pending op puts it back with no attempt counted (kept up to 24 h, then it counts attempts as before).
  - `remember_batch` raises `BatchStoreError` with two new fields: `unsent` (input positions that were never sent) and `maybe_ops` (one dict per group that may be stored). New client methods: `settle_pending_writes()` (resolve earlier writes by hash, send nothing; the explicit `totalreclaw_remember` tool, the memory mirror, auto-extraction and the drain call it before the write gate decides, so a ledger entry for a dead op cannot hide a fact that was never stored) and `resolve_maybe_op()`, which reports a bare `not_found` as `gone_unproven` (a lagging status index says it for a live op): the drain keeps such an entry, with no attempt counted, until the op is proven dead, terminally rejected, stored or reverted. The default `on_lost` takes the facts of a replaced, dropped or reverted write out of the ledger, and `settle_pending_writes()` also sends a write again (once) when the gate proves it replaced or dropped (see the userop PR).
  - `totalreclaw_remember` answers `{"stored": false, "unconfirmed": true, ...}` when its own write is sent but not confirmed in time; it does not report that as a failure and a repeat is blocked by the ledger.
  - Import and recrystallize count an unconfirmed group as "unconfirmed (may be stored)" and "not sent" separately from "failed", and never re-send it in the same run.
  - Tests: `tests/test_callers_maybe_stored_646_650.py` (drain + ambiguous + subgraph lag + the original mining later gives one write and one debit; settle before the gate; new error texts are never read as duplicates).

- **Back-to-back writes no longer hit AA25 (#646) and a fresh account's second write no longer hits AA20 (#650).** Merges together with the callers change (`fix/caller-maybe-stored-646-650`); never release one without the other. Both bugs had one cause: a single write returned when the bundler *accepted* the op, then the next write built against chain state that did not include it yet. Pimlico's paymaster simulation rejects the pipelined nonce (AA25) once the predecessor is bundled but not mined, and the old AA25 handler then waited for nonce + 2, which never arrives, so every back-to-back write lost its full 6 s. On a fresh account the accept-time "deployed" latch dropped the factory from the second write, which got AA20.
  - Every write now resolves the fate of earlier ops **by hash** (`resolve_fate`: executed, dead, gone, pending, unknown) before building: the receipt, then the chain nonce and `UserOperationEvent` logs read at one block, then Pimlico's status. "Dead" and "gone" must be seen twice before they release anything. The nonce is `max(chain nonce, floor)` where the floor only records executed ops. The deploy latch is set only from chain evidence (code present, nonce above 0, an executed op that carried the factory) or the simulator's own AA10 answer.
  - Once a send was attempted and not definitely rejected, the call is **pinned** to that nonce: it can never rebuild the same payload at a higher nonce until a fate verdict proves its attempts dead. `Already known`, an AA25 or a mempool AA10 on a re-send mean "ours is there". This also ends the old batch double-write (a slow batch was called dropped at 240 s, resubmitted, got AA25, and was rebuilt at nonce + 1: written and billed twice).
  - Waits are bounded: a predecessor gate window from the predecessor's accept time (interactive 30 s, background 90 s), a 10 minute maximum age after which a stuck predecessor stops blocking the account, a total deadline from call entry that includes the lock wait (60 s interactive, 150 s background, 390 s for a batch that waits for its own receipt), and a fast failure (about 10 s) when the public RPC is unreadable. New typed errors: `PredecessorPendingError`, `AccountBusyError`, `WriteDeadlineError` (all `NothingSentError`: nothing was sent), and `UserOpAmbiguousError` now carries `fact_ids`, `hashes`, `nonce` and `sent_block` ("maybe stored").
  - A single write that returned at accept (or at its deadline) is **sent again, once, when a later gate proves it replaced or dropped**: its nonce was used by another op (proven on-chain at one block) or the bundler says `rejected` / `failed` twice with the nonce unused. Same payloads, same fact ids, so it cannot execute twice. A `not_found` status alone is not proof (a lagging status index says it for a live op): the gate gives such a write a 20 s grace to turn dead (another process replaced it by a fee bump and that op mined) or terminal, and after that releases it through `on_lost` without a re-send. After the grace a write the bundler still only reports as `not_found` is moved to the stale list (nothing released, nothing re-sent) and re-checked at later gates: it is released and re-sent only on proof, and dropped from tracking after 24 h. The same rule applies to a record that went stale (older than 10 minutes). A send cut short by a cancel or an interpreter shutdown after the op was signed is parked too, so the next gate resolves it by hash. A batch whose op the bundler only reports as `not_found` after three sends now ends as "maybe stored" (`UserOpAmbiguousError`), never as "dropped": only a terminal `rejected` / `failed` status counts as dropped. Batch writes that end "maybe stored" are never re-sent here: their callers resolve them.
  - The explicit `totalreclaw_remember` tool waits for its own receipt (about one block) behind `hermes.tools.REMEMBER_TOOL_CONFIRM = "receipt"`; set it to `"accept"` for the old fast return. Background writers (mirror, reconcile, auto-extraction, import) keep the fast return plus the gate. Pin, unpin, retype, set_scope and forget use the interactive deadline.
  - `get_nonce` / `_eth_call` raise on a missing or non-hex reply instead of reading it as nonce 0. A sponsor-stage AA20 or AA25 backs off 1-2 s instead of burning attempts (Pimlico's simulator can be a block behind the public RPC); a mempool-stage AA10 waits for chain evidence and does not latch "deployed"; a nonce floor ahead of the chain after two reads 10 s apart (a reorg) resets to chain truth.
  - The batch splitter no longer halves a batch on AA20, AA25, AA10, `Already known` or any of the new typed errors (it used to read a sponsor-stage AA20/AA25 as "batch too big").
  - What does not change: keys, signing, the paymaster calls, UserOp field meaning, calldata and the protobuf payload. The build, sponsor, sign and send steps live in one function (`_build_sign_send`) that both writers and every re-send use.
  - Tests: `tests/test_userop_write_path_646_650.py` (51 cases on a fake bundler / EntryPoint / paymaster with a virtual clock, plus a seeded randomized fault schedule of 200 runs) with `tests/fakes/fake_erc4337.py`; `tests/fakes/repro_646_650.py` measures the bugs on a given client. The #431, #435 and #423 test files were rewritten for the new semantics with their safety assertions kept.
- **The Smart Account lookup fails closed instead of returning the EOA (internal#679).** When the RPC errored or answered with nothing, `_derive_smart_account_address` returned the EOA address as the Smart Account, so a write could be sent from an address with no code and a Hermes migration or setup could persist the wrong account. It now raises `SmartAccountLookupError` (retryable; nothing is cached, registered or written). Callers: `TotalReclaw.resolve_address` (and so remember / recall / forget / export) raises; Hermes `auto_migrate` logs a warning, leaves the install on the legacy path and retries next boot; the setup wizard's eager resolve does not write `scope_address`; the `doctor` check reports a warning; the pair ack helper `derive_smart_account_address_strict` still returns `None`. No caller needs the EOA in its place. A cached `scope_address` / `wallet_address` equal to the phrase's EOA (written by the old fallback) is no longer trusted: migration re-resolves it and fails closed if the lookup fails, `TotalReclaw(wallet_address=...)` ignores it, and `totalreclaw doctor` reports it as a FAIL with a fix hint. The lookup now tries `TOTALRECLAW_SA_RPC_URL` (if set), then `https://rpc.gnosischain.com`, then `https://sepolia.base.org` (same factory and same `getAddress` result on both chains, checked with a dummy owner), within 20 s in total. A bundle whose `account.smart_account` equals the owner EOA (core accepts it) is no longer used: `TotalReclaw.from_bundle` re-resolves over RPC and fails closed, the pair completion and auto-migrate refuse to persist one, the pair ack omits it, and `doctor` FAILs on it. The lookup queries the first two usable endpoints concurrently and raises if they disagree, and a factory answer must be 32-byte hex with a non-zero address. Key derivation is unchanged. Tests: `tests/test_sa_lookup_fail_closed.py`, `tests/test_auto_migrate.py`.

- **A failed relay pairing no longer says "You're all set".** When the completion handler returned a failure instead of raising (for example, writing the credentials failed), the gateway still sent the relay a plain ack, so the pair page reported success with nothing saved. It now nacks, as MCP does, and the page shows the error. Only short snake_case error codes are forwarded; free text such as an exception message (which can contain local paths) becomes `completion_failed`.

- **Agent-facing wording (internal#651, #727, #514, #472).**
  - Hermes SKILL.md and the system-prompt block name `USER.md` / `MEMORY.md` / "built-in memory" as the exception: when the user names the built-in store, the agent uses the built-in `memory` tool (the mirror still copies it into the vault).
  - Hermes SKILL.md tells the agent to stop its own background work before asking for a gateway restart, and never to write a pair link or relay host from memory.
  - `totalreclaw_report_qa_bug` failures (no token, GitHub error) now return `filed: false`, an `instruction` telling the agent to relay the failure to the user word for word, and a redacted local draft under `<state_dir>/qa-reports/`.
  - `totalreclaw_upgrade` checks the tier first: a Pro account gets `already_pro` and a clear message instead of a checkout error. If the status probe fails, the normal checkout path runs.
  - Tests: `tests/test_upgrade_tool.py`, `tests/test_qa_bug_report_rc3.py`.
- **Replacing a paired account no longer risks leaving you without a valid `credentials.json` (internal#674).** `credentials.json` is now written atomically (temp file created exclusively with mode 0600, fsync, rename), so a crash leaves either the complete old file or the complete new one, and a symlinked path is replaced rather than written through. On a confirmed replace, `preserve_credentials_before_replace` now only copies the old file to `credentials.json.replaced-<UTC>` (millisecond stamp, random suffix, exclusive create); the old `credentials.json.bak` is moved aside only after the new file is written (`finish_credentials_replace`), and a failed write removes the copy only if `credentials.json` is still byte-identical to it (`abort_credentials_replace`). Tests: `tests/test_credential_safety_674_618_608.py`.

- **A running Hermes gateway switches to the new account after a confirmed replace (internal#618).** When `credentials.json` changes on disk behind a running process (the completion sidecar finishing a replace-mode pairing), `AgentState.get_client()` now reloads the client from the new file instead of serving the old account until a restart. The reload is skipped when the credentials came from the environment or an external provider, and a failed reload keeps the previous client.

- **Replace-pairing review fixes (internal#674, #618).** A failed `credentials.json` write during a confirmed replace now stops the switch (the running client keeps the old account, the pairing is nacked); credentials files are forced to mode 0600 whatever the umask; a reload after an on-disk change is read-only; `totalreclaw doctor` warns when a derived bundle has no `account.smart_account`.

- **`totalreclaw doctor` no longer reports `[FAIL] credentials.json has no mnemonic field` for derived-bundle credentials (internal#608).** A `version: 2` / `derived-bundle-v1` file is reported as OK (recovery phrase not stored on this host) and its Smart Account address is read from `account.smart_account`. Legacy files with no mnemonic still fail the check.

- **Batch writes no longer store a fact with an on-chain decayScore below 0.3 (#789, interim).** The subgraph marks any fact under 0.3 inactive, so a batch-written fact with importance 2 (or a legacy 0.2 float) was invisible to every client. `store_fact_batch` (remember_batch, auto-extraction, import, recrystallize) now floors live facts at 0.3 (`ACTIVE_DECAY_THRESHOLD`); tombstones still write 0, and the single-fact `store_fact` (`remember`, Session Crystals scored 1-2) is floored the same way with values >= 1 byte-identical. The canonical-scale decision is separate. Staging check pending: write an importance-1 and an importance-2 fact and confirm `isActive: true`. Tests: `tests/test_decay_floor_789.py`.

- **The on-chain decayScore is now one constant for every live fact: 1.0 (#789).** `0` = tombstone, `1.0` = live; it carries no importance. Before, single writes stored the raw importance (8) and batch writes stored `importance / 10` or the raw value, and the subgraph hides any fact under 0.3, so a fact with importance 2 (or a legacy 0-1 float below 0.3) disappeared. `store_fact`, `store_fact_batch`, pin/unpin and retype/set_scope now call `operations.live_decay_score()`, which uses `totalreclaw_core.live_decay_score` when the installed core has it and a local constant otherwise (tests: `tests/test_decay_score_789.py`, `tests/parity/test_decay_score_parity.py`). Importance is read from the decrypted blob everywhere: recall candidates (and so contradiction detection), and `export` (the `importance` field is now an int 1-10, not a decayScore). Facts already hidden by the old behaviour stay hidden until the subgraph is redeployed. The Hermes `remember` tool text no longer says importance maps to decayScore via /10.

- **The Hermes plugin loads fast after `pip install`, and session finalize fits Hermes' 10 s budget without losing work (internal #726, #657).**
  - `import totalreclaw.hermes` no longer imports the write stack (`client`, `userop`, `eth_abi`, numpy, the embedder). `totalreclaw/__init__.py` resolves `TotalReclaw` and the relay exceptions on first use (PEP 562) and `agent/lifecycle.py` imports `per_fact_results` lazily. The same import measured about 2.3 s warm (more on a first import that compiles `.pyc` files) and now takes about 0.4 to 0.7 s; the registered tools and schemas are unchanged.
  - `on_session_finalize` works to a deadline (default 8 s, `TOTALRECLAW_FINALIZE_BUDGET_SECONDS`). Unprocessed messages are written to the pending queue first; inline extraction and the Crystal run only when the remaining budget covers the longest that stage has taken in this process (`TOTALRECLAW_FINALIZE_STAGE_ESTIMATE_SECONDS`, default 12 s before it has run). Work that does not fit stays queued and the next session's drain extracts it and writes the Crystal.
  - Behaviour change: a one-shot `hermes chat -Q` close now defers its facts and Crystal to the next session start (they used to land 10-25 s after close, outside the hook). The queued record keeps the original session id, so the facts and the Crystal are still tagged with the original session, and a deferred Crystal skips its length gate on replay.
  - The session-start drain is time-boxed with the same budget: batches it does not reach in time stay queued for a later session start. It re-journals the batches it pops (keeping `attempts`, session id and the Crystal flag), so a kill mid-drain no longer loses them, and a paused-reads or outage re-queue keeps the Crystal flag.
  - Delivery is at-least-once: a kill between a deferred Crystal's store and its queue-record removal can store that Crystal twice (a replay inside one process is skipped).
  - Tests: `tests/test_finalize_budget.py`, `tests/test_hermes_import_budget.py`.

- **A Session Crystal with importance 10 is stored as 10 again, not 1 (regression from #807).** The Crystal producer sends `importance / 10.0`, so 10 arrived as the float `1.0`, which `normalize_importance` read as 1 on the 1-10 scale. Floats in `(0, 1]` are now the legacy 0-1 scale (1.0 -> 10, 0.8 -> 8); ints stay 1-10 by type (`1` is still 1, #704). The on-chain decayScore was never affected. Tests: `tests/test_importance_scale.py`.

- **`import_*` and `remember` now honour the 1-10 importance scale (internal#704).** `remember(importance=1)` and every import-progress note (default 0.7) were stored at importance 10, because values `<= 1` were read as the 0-1 scale and multiplied by 10. `normalize_importance` now decides by type (int = 1-10, float strictly in (0, 1) = legacy 0-1, other floats = 1-10); internal producers pass the int, and pending entries queued by older versions are decoded at the drain. `decayScore` is unchanged on purpose. Tests no longer touch the real `~/.totalreclaw/credentials.json` (an autouse fixture points `HOME` at a temp dir).

- **OpenAI-compatible providers accept the extraction prompt in `json_object` mode (internal#590).** `_call_openai` now makes sure the word "JSON" appears in the messages whenever it sends `response_format: {"type": "json_object"}`; OpenAI rejects the request with a 400 otherwise, which stopped auto-extraction for OpenAI and OpenRouter-to-OpenAI users. The default z.ai path is unchanged.

- **Hermes auto-recall now computes the query embedding (internal#639).** The pre-turn recall was lexical-only, so a paraphrase such as "dietary preference" could not find "User is vegetarian". It now passes the query embedding to `client.recall` when the embedding model is already loaded (a background warm-up loads it off the turn path, nothing is downloaded or fetched on the turn), under a 2 s timeout; on any failure it falls back to the lexical call as before.

- **Recrystallize keeps pinned facts, and the pin-status read checks the owner (internal#558, items 2 and 4).** A confirmed recrystallize run tombstoned every fact of a re-segmented session, pinned ones included. Pinned facts and Crystals are now left out of grouping and of every forget call, and the dry-run summary reports how many facts were kept. `get_fact_pin_status` now raises when the fetched fact's owner differs from the caller's, which the pin guard already treats as fail-closed.

- **`totalreclaw_remember` derives entities at write time (internal#728).** Explicit remembers were stored with no entities, so a remember-then-pin fact never used core's entity-id path in contradiction detection. Entities are now derived with the same helper recall uses (type `concept`); a derivation error stores the fact without entities. The contradiction summary log gains `no_name_overlap` with the true no-shared-name count (`no_shared_entity` keeps its key and counts all in-band, not-skipped pinned candidates).

- **`totalreclaw_status` reports a still-denied account as paused during the re-probe gap (internal #666).** The `reads` block now comes from the read-block episode record instead of the live pause window, so `paused` no longer flips to `false` between the deadline and the next probe. Same keys and shape. `_set_read_block` now runs its episode read-modify-write under a lock, and the comment that said nothing does a read-modify-write is corrected. Tests: `tests/test_hermes_read_block_notice.py`; also two recrystallize checkpoint tests (internal #785): a pre-#753 checkpoint loads with an empty `new_fact_ids_by_old_id`, and a partial failure in the second batch of a multi-batch session resumes without re-writing landed facts (`tests/test_recrystallize.py`).

- **Forget guard and explicit write gate catch paraphrases (internal #715, #777).** Python fallbacks mirror the new core rules; the core binding is used when it has them (core change: see `rust/totalreclaw-core/CHANGELOG.md`).
  - After a fact is forgotten, auto-extraction no longer re-stores it reworded with no shared content word ("User doesn't eat meat." after "User is vegetarian."): new match reason `paraphrase` at cosine >= 0.80, skipped when the forgotten fact names something, when the wording is a one-for-one swap, or when it adds a relation word. Relation words ("sister", "brother", ...) also stop a different subject from matching `superset` and `anchor`. An explicit remember is not blocked by this and a paraphrase match does not release the ledger entry.
  - `totalreclaw_remember` of a short text whose names and words all appear in one longer stored fact (cosine >= 0.65) now returns the existing `possible_duplicate` result with `match: "contained"` instead of writing a second copy; `force=true` still stores. Auto-extraction does not use this rule.
  - On the labelled fixture (57 pairs): forget guard P 0.87 / R 0.76 (was 0.50 / 0.12; the 2 FPs are the known padded value changes), explicit gate P 0.88 / R 0.78 (was 1.00 / 0.11), combined P 0.87 / R 0.77 (was 0.60 / 0.12). Known limits: partial-overlap paraphrases, padded agent text below 0.65, a padded value change in the same slot ("User is vegan and gluten-free." after "User is vegetarian." was forgotten) is dropped, and an explicit remember of a forgotten fact is still never blocked (the H13.2 agent-initiated re-store).
  - Tests: `tests/test_paraphrase_labels.py`, `tests/test_forget_sticks_605.py` (`test_715_*`), `tests/test_write_gate.py` (`test_777_*`).

- **An LLM outage no longer drops the auto-extraction window (internal #604, #553).** A window whose extraction call stayed rate-limited or down through its retries (for example z.ai 1302) was marked processed and lost. Now it is kept in the buffer for 2 more cycles, then queued for the next session (the queue records an `attempts` count), and dropped with a WARNING only after 5 failed cycles. The session-start drain re-queues an outage batch with one more attempt and makes one LLM call, not one per batch. Zero-facts answers and non-retryable errors (for example HTTP 400) are unchanged. Tests: `tests/test_extraction_outage_requeue.py`.

- **`totalreclaw_export` no longer leaves plaintext vault dumps on disk indefinitely (internal#645).** Each export run, and the first session start of each Hermes process, now deletes `totalreclaw-export-*.json` files older than 24 hours from `~/.totalreclaw/exports` (nothing outside that directory, no symlinks), and re-asserts the directory mode 0700 (files were already 0600). Small vaults are still returned inline without writing a file.

- **The Session Crystal skip log now names the PII decision and category (internal#731).** The line reads `Session Crystal skipped: sensitive content (decision=... category=...)`; the text is never logged.

- **A subgraph error body no longer reads as an empty result (internal#559).** The indexer reports errors as HTTP 200 with `{"errors": [...]}` and no `data`. Export, retype / set_scope, the pin/unpin fact lookup, the recent-facts section, Crystal re-key vault fetch now raise `SubgraphQueryError` (categorical message; the first error message goes to DEBUG logs only), so an error mid-export fails the export instead of returning a truncated one, and retype no longer says "Fact not found". Recall keeps returning empty results on an error body but logs a WARNING.

- **Hermes: defensive per-turn dedup guard and a provider instance-id diagnostic (internal#720).** QA logs showed two auto-extraction runs 0.1-0.7 s apart on about 10% of turns, which suggests two provider instances in one Hermes process sharing one state. `ingest_turn` now drops a repeat delivery of the same (session id, turn content) within 30 s, so the turn is counted and extracted once; an identical user+assistant pair repeated in one session within that window is treated as one turn. The memory provider also logs an INFO line with a short random instance id and the pid on creation and on `initialize`. The root cause is to be confirmed from the new logs on QA; if they show two pids or two module copies, this guard does not cover it.

## [2.6.0] — 2026-11-23

### Fixed

- **A sensitive-data confirmation token now only works for the value it was issued for, and for its own conversation (#718).** `ConfirmationStore` keeps an HMAC-SHA256 of the normalized text (random per-process salt; the plaintext is never stored), so a "yes" about card A no longer authorizes card B. A retry with a different value is rejected like an invalid token. When the tool call carries a `session_id`, the token is also bound to that conversation and that conversation's own turn counter must advance; another chat finishing a turn no longer releases it. Without a `session_id`, only value binding and the process-wide turn counter apply. Expiry, max-live and the notice text are unchanged. Tests: `tests/test_pii_adapter.py` (`TestConfirmTokenBinding`).

- **Quota copy takes its numbers from the relay.** The session-start quota nudge, the upgrade tool description and SKILL.md no longer hardcode the Free or Pro cap: they use `free_writes_limit` and the new `upgrade_writes_limit` from `/v1/billing/status`, which the relay sources from Stripe. The nudge is skipped when the relay sends no limit, instead of assuming 250.

- **The write-quota retry queue no longer re-queues facts that were stored when Hermes shuts down mid-batch (#777).** A drain whose batch was cut short by interpreter shutdown put every fact back in the queue, including those that had landed. After the restart the next drain sent them again. A plain fact was dropped there only if the subgraph had indexed it by then. A queued session Crystal skips the write gate (#749), so it was stored a second time.
  - `run_sync` re-raises a batch error that mentions interpreter shutdown as a new `InterpreterShutdownError`, which dropped the error's `batch_results`. `per_fact_results` now also reads the error it was raised from.
  - At shutdown the drain puts back only the facts that were not stored, and counts no attempt for them.
  - Tests: `tests/test_batch_id_alignment_751.py` (section 6).

- **The Hermes plugin manifest now reports the package version (and the source `SKILL.md` version matches).** `hermes/plugin.yaml` carried a hardcoded `version: 2.3.1rc26` in installed packages; the publish workflow now syncs it to the package version (as it does for `SKILL.md`), and a test keeps the source `plugin.yaml` and `SKILL.md` versions equal to `pyproject.toml`.

- **The write gate now also checks the facts this process saw while relay reads are paused (internal rc2 QA Finding #2).** During a read pause the gate decided with the recent-write ledger alone, so an explicit `totalreclaw_remember` of a restated fact ("I live in Porto and I work at Tidewater") stored duplicates of facts the process had fetched minutes earlier. The gate now keeps an in-memory view of the facts (with embeddings) seen by its own topical fetches and the extraction dedup-context fetch, for 6 hours (max 300, never persisted, dropped on forget; pin/unpin/retype rewrites carry it to the new id), and uses it when the topical read fails. Writes are still never blocked by a read failure; a near-duplicate returns the usual `near_duplicate` result and the model can still force the write. The log line is now `vault view degraded: reads paused (write gate: ledger + N cached)`. Facts this process writes also enter the view, so they stay covered after the 15-minute ledger expires. Limits: blind auto-extraction (past the deferral cap) still decides on the ledger only; and a forget or edit made on another device can leave a stale cached entry for up to 6 hours during a pause.

- **An empty LLM extraction is no longer overridden by the pattern extractor (internal rc2 QA, H15).** The LLM correctly answered `{"topics": [...], "facts": []}` because the facts were already in the vault, but `auto_extract` treated the empty list as "no LLM" and ran the regex extractor on the same turn, which stored the fragment "at Tidewater. Nothing has changed there" as a new fact (pattern output also skipped the post-filters and the embedding dedup). Now the pattern extractor runs only when no LLM config resolves (`extract_facts_llm` reports this through a new optional `outcome` dict); an empty answer, an LLM error or an all-empty candidate run extracts nothing that cycle (an error logs a WARNING with the exception type only). Pattern output goes through the product-meta, instruction-fragment and sentence-fragment filters and the embedding dedup (new `heuristic_fallback_facts`), each pattern's capture now stops at the first sentence end, and its facts are subject-shaped ("User works at Tidewater"). After an LLM error the turn is not extracted (as before, minus the regex fallback).

- **A new fact is no longer dropped just because it overlaps a pinned fact; the extraction LLM confirms the conflict first (internal Hermes QA of 2.6.0rc2, Finding #4).** The pinned-fact check in the contradiction resolver detects topic overlap, not contradiction. In the rc2 QA run it dropped 6 auto-extracted facts, 4 of them false positives, among them a real new fact about the same company and "User works at Tidewater." (a pin made from an agent remember has no entities, so the 2.6.0rc2 name-in-text match fired on any in-band fact that named the pin's subject). Measured offline, true reversals (cosine 0.73-0.85) and unrelated facts about the pin's subject (0.49-0.77) overlap, so no threshold separates them. Now, for each pinned hit, `agent/pin_check.py` asks the extraction LLM (same config as extraction) one yes/no question: does the new fact say the pinned fact is no longer true?
  - In-band hit (core's `existing_pinned`): YES drops the fact; NO keeps it (`check=llm_no`); no clear answer (no LLM config, timeout, upstream error, unparseable reply, or budget spent) drops it as before (`check=unconfirmed`).
  - High band: core never reports a pinned candidate at cosine >= 0.85, so terse reversals ("Tidewater is keeping analytics in Postgres; the ClickHouse migration is shelved.", 0.893) were stored next to the pin. Pinned candidates in `[0.85, 1.01)` with a name or entity link are now checked as well; only a clear YES drops the fact, anything else stores it (as in rc2).
  - Bounds: 6 s per check including the model fallback walk (`PIN_CHECK_TIMEOUT_S`), at most 3 checks per extraction cycle (`PIN_CHECK_MAX_CALLS_PER_CYCLE`), and a shared 8 s deadline per cycle (`PIN_CHECK_CYCLE_BUDGET_S`, measured from the start of contradiction detection); a check starts only with at least 0.5 s of it left. The LLM config is the one `auto_extract` already uses, resolved with `detect_llm_config()` when it was called without one.
  - Logging (INFO, no fact text): the drop line is now `... contradicts a pinned fact (reason=existing_pinned, pinned=<8 hex>, check=llm_yes|unconfirmed, link=entity|name, sim=0.xxx)`; an overruled match logs `pinned fact <8 hex> matched (link=..., sim=...) but the LLM check found no conflict; fact kept (check=llm_no)`; the summary line ends with `pinned_llm_no=N pinned_unconfirmed=N pinned_high_checked=N`. Existing keys are unchanged.
  - Core is unchanged. Live eval (not in CI): `python/scripts/eval_pin_check.py` with `python/tests/fixtures/pin_check_cases.json`.

- **A forgotten fact restated with extra detail stays forgotten, and "remember X again" releases the forget-ledger entry (internal Hermes QA of 2.6.0rc1, H13).** Two bugs in the forget ledger (#605):
  - Auto-extraction stored "User is vegetarian (does not eat meat) and always orders the lentil curry near Bolhão" even though "User is vegetarian." was forgotten: the padded text scored below the `superset` cosine floor. The matcher now has a `clause` rule (a clause of the candidate that states the forgotten fact), in the core library and in the Python fallback. The skip is logged as `Skipping extracted ADD: restates forgotten fact <id> (clause)`.
  - An explicit `totalreclaw_remember` of the fact, also padded ("User is vegetarian again (does not eat meat), resuming as of ..."), released nothing, so the stale entry kept suppressing the extractor's short form one minute later. The release now uses the new core function `forget_release_ids` (the suppression matcher plus a more permissive "mentions every content word" rule). It also runs before the duplicate-suppression check and the write gate, so a remember that is skipped as a duplicate still releases. A text blocked by the PII screen or as an agent self-directive still releases nothing.
  - The release is always logged, with counts only: `forget ledger: explicit remember released N of M entries` (also when N is 0; silent only when the ledger is empty).
  - Needs a `totalreclaw-core` build with `forget_release_ids` and the `clause` rule (core 2.7.0); with an older core the client falls back to the Python port for the release, and uses the older core's `match_forgotten` (no `clause` rule) for suppression.

- **The sensitive-data override now needs a confirmation token from an earlier blocked call.** Hermes QA of 2.6.0rc1 (H12) found the chat model passing `allow_sensitive: true` on the first `totalreclaw_remember` call, so a card number and an IBAN were stored with no block notice and no user confirmation. Now `allow_sensitive` is honoured only with the `confirm_token` from a previous block result, when the token is unused, under 30 minutes old, for the same category, and at least one conversation turn has completed since the block. Otherwise the call is treated as if `allow_sensitive` were not set, and a block returns a new token. The block result gains `confirm_token` and `next_step`. Found in review: `totalreclaw_import_batch` stored model-supplied text with no sensitive-data screen, so imports now drop sensitive facts the way auto-extraction does (counted as skipped, logged by count and category only).

- **The agent can now see which memories are pinned, and a forget reports it (H14, Hermes QA of 2.6.0rc1).** In the H14 run the chat model forgot a pinned memory because nothing told it the memory was pinned. `totalreclaw_recall` now adds `"pinned": true` to pinned memories (the key is left out otherwise). `totalreclaw_export` entries carry `"pinned": true` for pinned facts. `totalreclaw_forget` adds `"was_pinned": true` when the memory it deleted was pinned, read from the blob already fetched for the forget ledger (no extra network call; explicit forget still deletes pinned memories, as before). SKILL.md tells the agent not to forget a pinned memory unless the user asked to forget that specific memory, and to ask about unpinning or removing when the user reverses a pinned decision. More INFO logging: the contradiction summary line ends with `pinned_candidates=N no_shared_entity=N out_of_band=N`, and an explicit forget logs `forget: tombstoned (pinned=<true|false|unknown>, via=tool|mirror)` (no ids or text).

- **Auto-extraction no longer writes while relay reads are paused (found by Hermes QA of 2.6.0rc1, H15).** During a read pause (free-tier read throttle, about 35 minutes) extraction still ran with no view of the vault. The LLM dedup context, the embedding dedup and the store-time gate all fell back to the last few local writes, so restatements of an existing fact were stored. Now, when reads are paused, auto-extraction waits: it does not call the LLM, stores nothing and keeps the messages. The first extraction after the pause covers the deferred turns (in `mode="full"` when the buffer is longer than the turn window), with the vault in view.
  - Past 40 waiting messages it extracts anyway and logs a WARNING (`auto-extraction ran without a vault view`), so facts are never dropped.
  - At session finalize, idle roll and pending-queue drain the messages are persisted to the pending queue (#148) and extracted at the next session start. Context compaction cannot wait, so it extracts as before and logs the WARNING.
  - Explicit `totalreclaw_remember` is unchanged.

- **A batch that partly fails no longer loses the facts it did store (#753).** When one group of a `remember_batch` call was stored and another failed for a reason other than the write quota, the call raised a plain `RuntimeError` that did not say which facts landed. Callers treated the whole batch as failed:
  - Auto-extraction logged stored facts as "not stored" and did not record them. An `UPDATE` whose replacement was stored kept its old fact, so both versions stayed in the vault.
  - The write-quota retry queue (#747) put stored facts back in the queue, where the next drain could write them a second time.
  - Recrystallize lost the ids of a session's facts that had landed, so a resumed run wrote them again.

  Now:
  - The error is a `BatchStoreError`, still a `RuntimeError`. It carries `batch_results`, with one entry per input fact holding the id or `None`, the same shape as `BatchIds.batch_results` and `RelayWriteQuotaExceeded.batch_results`. The new `totalreclaw.client.per_fact_results(outcome, n)` reads that per-fact outcome from a return value or an error.
  - Auto-extraction records the stored facts, tombstones the old fact of a stored `UPDATE`, and reports only the facts that failed. A partial success counts as a successful write, so queued facts get their retry.
  - The retry queue keeps only the facts that failed.
  - Recrystallize saves the facts that landed in its checkpoint after every batch, including a batch that then failed. A resumed run writes only the facts still missing, even after a hard kill between batches.

- **Batch fact ids now stay with their own facts when part of a batch is skipped (#751).** `remember_batch` returns only the ids of the facts it stored. When a group was skipped as a duplicate, the list got shorter, and callers that matched ids to facts by position moved every later id onto the wrong fact. In auto-extraction, an `UPDATE` whose replacement was skipped could still delete (tombstone) the old fact, which lost data. In the write-quota retry queue (#747), skipped facts were dropped silently.
  - `remember_batch` still returns a `list[str]` of stored ids, now a `BatchIds` with a `batch_results` attribute. It has one entry per input fact, holding the id or `None` when that fact was skipped, the same shape as `RelayWriteQuotaExceeded.batch_results`. Auto-extraction and the retry queue match ids to facts through it.
  - A queued fact the batch writer skips goes back to the queue with one more attempt counted, and is dropped at the existing attempt limit.
  - A store error counts as a duplicate only when `409` appears as a whole word. Before, `409` anywhere matched, including the digits inside a hex hash or address in an unrelated bundler error, and that error was then dropped silently. The managed relay never returns 409 for writes. The import engine's per-fact path uses the same check.

- **The session summary is no longer lost when the monthly write allowance is used up (#749).** A session Crystal the relay refused for quota was only logged. It now goes into the same encrypted retry queue as refused auto-extracted facts (#747) and is stored once saving works again, as the Crystal that would have been written at session end: same metadata and `session_id`, no embedding, and the parts the user has forgotten since it was queued are removed (#605 / #640). The refusal reaches the user through the once-per-session notice. Queued facts now keep the time they were refused as `created_at`, instead of taking the time the queue drains, so the vault groups them with their conversation. The notice's count reads correctly for one memory ("1 new memory is kept on this device"). Tests: `tests/test_write_quota_747.py` (section 7).

- **A used-up monthly write allowance is no longer silent, and auto-extracted facts are no longer lost (#747).** The relay refuses a write over the cap with `403 {"error": "quota_exceeded"}` on `/v1/bundler`. The client never read that body, and `remember_batch` turned the error into a `RuntimeError` with no status and no "quota" in its text, so even the billing-cache invalidation added for #663 never ran. Auto-extraction logged "Fact not stored (batch failure)", marked the messages processed and moved on: 44 facts were dropped on one install over three days, and the user only found out by asking. Now:
  - The bundler path raises `RelayWriteQuotaExceeded` (an `httpx.HTTPStatusError` subclass, not a read error, never pauses reads). `remember_batch` re-raises it with `batch_results`: the id of each fact stored before the refusal, `None` for the rest.
  - Auto-extraction keeps the facts that landed, puts the refused ones (and any later chunks, which are not sent) in an encrypted per-account queue (`~/.totalreclaw/pending-store-<eoa>.enc`, vault key, never plaintext, at most 500 facts), and queues a `[totalreclaw] New memories are NOT being saved ...` notice for the next turn, once per session. The notice gives usage and the reset date (one bounded `/v1/billing/status` lookup) and offers the upgrade on the free tier. It is added next to any pending warning instead of replacing it.
  - The queue is stored, one batch at a time, after the next successful write and at session start when billing shows room again (month rolled over, or Pro). Each queued fact is re-embedded and skipped if the user has since forgotten it or it is already among the 50 newest facts or this process's recent writes. A queued UPDATE is stored as a plain fact; it no longer tombstones the old one weeks later. Facts the relay still refuses go back to the front of the queue. A "Saving memories works again" line follows a refusal that was announced.
  - `totalreclaw_remember` returns `{"stored": false, "error_code": "quota_exceeded", "tier", "used", "limit", "resets_at", "upgrade_url", "instruction"}` instead of the raw httpx text. A refused write from the built-in memory mirror (which nobody reads) queues the next-turn notice instead.
  - `BillingStatus.resets_at` is parsed from `/v1/billing/status`.

  Tests: `tests/test_write_quota_747.py`.

- **Near-duplicate memories are no longer written by the USER.md mirror, reconcile or explicit `totalreclaw_remember` (internal #632, #501).** Every write path now goes through one store-time gate (`totalreclaw/write_gate.py`, core `decide_write`). It compares the new fact with the facts the subgraph returns for it and with a list of facts this process wrote in the last 15 minutes, which covers the subgraph's indexing lag. An exact copy after normalization ("User is vegetarian" vs "User is vegetarian.") is never written twice. A near copy (cosine >= 0.85) is skipped by auto-extraction, returns `possible_duplicate` from `totalreclaw_remember` (the agent retries with `force=true` if the text adds or changes information), and is written by the mirror and reconcile, which cannot tell a paraphrase from a changed value. The list lives in memory only and is never written to disk. A duplicate of a pinned fact never replaces it.

- **[PRD-04 F1 / DEP-5] Pinned facts are protected from auto-extraction.** An auto-extraction UPDATE or DELETE whose target is pinned is now dropped (`agent/pin_guard.py`). When the pin state cannot be read, DELETE is dropped and UPDATE is stored as a plain ADD, so nothing is tombstoned. The contradiction resolver now receives entity refs and pin state, so it actually runs, and a new fact that contradicts a pinned fact is not stored (core `SkipNew { reason: existing_pinned }`). Other resolver outcomes stay log-only until DEP-12. Log lines carry the category only, never fact text or ids.
- **A fact the user asks to forget stays forgotten (internal#605, #640).** `totalreclaw_forget` tombstoned the fact, but auto-extraction kept reading text that restated it: the turn that first said it, the forget turn itself, an answer the agent built from Hermes' own session search, or the session summary. The dedup context only lists active facts, so nothing told the write path that the user had deleted it, and it came back ("Inês proposed PgBouncer but this is now outdated", "User previously identified as vegetarian and asked for that record to be removed"). Now a user-asked forget decrypts the fact first and adds it to a forget ledger: one file per account at `~/.totalreclaw/forgotten-<eoa>.enc`, encrypted with the vault key, never plaintext and never on-chain. Before every auto-extracted write (turn, compaction, session end, pending drain) the client drops a candidate that restates a forgotten fact, and drops notes about a deletion ("user asked to forget X"). The session summary drops the same sentences and items. The check is lexical plus semantic, so a new value in the same slot still stores ("favorite color is green" after "blue" was forgotten). An explicit `totalreclaw_remember` of the fact brings it back and clears the entry. Copies of Hermes' built-in memory writes can't bring it back, and internal tombstones (UPDATE, mirror replace) don't enter the ledger. The matcher is `totalreclaw_core.match_forgotten` / `is_forget_request` when the installed core has them (core 2.7.0+), else an identical Python port. `TotalReclaw.forget()` gains `suppress_reextraction=False`; the ledger is `TotalReclaw.forget_ledger`. The ledger is per machine: a second device or another client does not see it yet.
- **SKILL.md** no longer claims pinned facts surface in every recall. They rank higher when they match the query.
- **Pro tier copy is 3,000 memories/month ($3.99/month), not 1,500.** Stripe is the source of truth (Free 250/month, Pro 3,000/month). Updated `SKILL.md`, the session-start quota nudge (the Pro nudge now quotes the relay-returned limit instead of a hard-coded number) and the `totalreclaw_upgrade` tool description. Text only; no behaviour change. Later in this release, #788 removed the numbers from the same three surfaces, so 2.6.0 itself states no quota number (see "Quota copy takes its numbers from the relay").
- **Server-tuned settings now reach Hermes.** `AgentState.set_billing_cache` had no production caller, so `on_session_start` always found an empty billing cache and `update_from_billing` never ran. The relay's `recall_top_k`, `extraction_interval`, `max_facts_per_extraction` and `max_candidate_pool`, the >80% write-quota warning and the update-available notice never applied. The eager account register now caches the `client.status()` response it already fetched, so the first session of a process makes no extra request. Once that copy is older than the 2-hour TTL, `on_session_start` makes one refresh capped at 5 seconds. A slow or failing relay never blocks or breaks a session: on failure or timeout the current settings stay (the built-in defaults on a fresh process) and the next session tries again. No refresh is attempted in a session whose eager register just failed. Env overrides (`TOTALRECLAW_RECALL_TOP_K`, `TOTALRECLAW_EXTRACT_INTERVAL`, `TOTALRECLAW_MAX_FACTS_PER_EXTRACTION`, `CANDIDATE_POOL_MAX_FREE` / `_PRO`) still beat the server. A write refused for quota (relay 403) now drops the cached billing data, so the next session re-fetches it and shows the quota warning instead of waiting out the TTL. A relay-served `max_candidate_pool` is capped at 250 (`MAX_SERVER_CANDIDATE_POOL`) until a large-vault measurement; the env overrides are not capped. Visible effect with today's relay values: recall settings are unchanged (both relays serve `recall_top_k` 16, and the relay's pool of 2,000 is capped to today's 250), free users see the quota warning above 200 of 250 writes, and users on an older stable see the update notice at most once a day. Tests: `tests/test_hermes_billing_cache_fill.py`.
- **Sentence fragments are no longer stored as facts.** Auto-extraction stored a question fragment ("these days?") and a bare clause ("to restore it, not create a new one") as user facts. A narrow post-filter now drops a candidate fact that is a question, or that starts lower-case with no capital letter and no "user" anywhere. On the small-model testbed it matches 9 of about 38,000 stored facts from earlier runs, none of them a gold fact. Runs in both `extract_facts_llm` and `extract_facts_compaction`, next to the #471 filter.

### Added

- **[PRD-04 DEP-3] Topical dedup context for auto-extraction.** Before each extraction the LLM now sees the 20 facts most related to the conversation (recall on the last 4 messages, with embeddings), the facts written in the last few minutes and the 10 newest facts, rendered by core `build_dedup_context` (pure-Python fallback for older cores). It replaces `recall("recent context", top_k=50)`, which only covered vaults of about 50 facts. Pinned facts are listed first and marked read-only, with a note to ADD new information instead of updating them. An UPDATE without `existingFactId` is treated as an ADD. `TotalReclaw.fetch_recent_facts(limit)`, `embedding.is_model_available_locally()`.
- **Recall pin boost.** Recall ranks a pinned fact as if it were 1.5× more relevant (BM25 and cosine), through core `rerank_with_config(..., pin_boost=)` (`operations.PIN_BOOST_DEFAULT`). It moves up past facts that match the query almost as well; it does not put unrelated pins on top. The option is feature-detected: a `totalreclaw-core` wheel without it keeps the old ranking. Core applies no boost when the query has no embedding (Hermes auto-recall until DEP-8).
- `TotalReclaw.get_fact_pin_status(fact_id)`.
- **[PRD-04 DEP-4] Sensitive-data filter (block-and-tell).** New `totalreclaw.pii` adapter over core `pii_filter`.
  - Automatic extraction, the end-of-session Crystal and the built-in memory mirror (`on_memory_write`) store only text the filter allows.
  - `totalreclaw_remember` refuses secrets and sensitive identifiers, returning `{"stored": false, "blocked": "sensitive", "category", "message", "override": "allow_sensitive"}`. The new `allow_sensitive` parameter stores the item after the user confirms.
  - Logs never carry the screened text.

  Requires a core release with `pii_filter` (2.7.0). See `docs/guides/sensitive-data-filter.md`.

### Changed

- **New INFO log lines make extraction auditable.** `vault view degraded: reads paused ...` (extraction dedup context and write gate; it was DEBUG), `auto-extraction deferred: reads paused until HH:MM UTC (N messages kept)`, and one summary per cycle: `auto-extract: P proposals, d pii-dropped, k noop, j gate-skipped, f forget-skipped, s stored, o other` (P counted before the sensitive-data drop; `other` = cap, contradiction and pin-guard removals, DELETEs and failed writes, so the parts add up to P) (counts only, never fact text).

- **Auto-extraction stores fewer non-facts** once the client runs on a core release with the new extraction prompt (see the core changelog): no assistant advice recorded as the user's decision, no traits inferred from a single request, no past activity typed as `commitment`. On a held-out set of real chats, precision of stored facts rises about 10 points at a recall cost of about 2 to 3 points.

## [2.5.3] — 2026-11-02

### Added

- **Users never configure the extraction model, and can change it in chat.** Each provider now has an ordered list of tested extraction models instead of one, chosen per endpoint for z.ai: `glm-5.3-flash` then `glm-4.5-flash` on the Coding plan, `glm-4.5-flash` on the Standard (pay-as-you-go) endpoint, where `glm-5.3-flash` is paid. When a model turns out to be unusable for the user's key (404 / unknown model, 401 / 403, z.ai "Insufficient balance" on both endpoints, or empty answers twice in a row), extraction moves to the next model and finally to the chat model, logs one INFO line, and remembers the choice for the process (30 minutes for the balance and empty cases, since z.ai also reports Coding-plan rate limits as 1113). Timeouts, 5xx and ordinary rate limits never cause a downgrade. A user who wants a specific model asks the agent, which calls the new `totalreclaw_set_extraction_model` tool (`default` resets); the choice is stored in `~/.totalreclaw/settings.json` and applies from the next turn, with no `.env` edit and no restart. The same setting is available as `totalreclaw extraction-model [MODEL]`, and `totalreclaw_status` reports the model in use and why (`env` / `setting` / `default` / `fallback`). `TOTALRECLAW_EXTRACTION_MODEL` stays as the operator override and wins over the setting. Gemini's default is now `gemini-2.5-flash-lite` (`gemini-flash-lite` is not a Gemini model id) and OpenRouter's is `anthropic/claude-haiku-4.5`; the OpenClaw plugin's last-resort table carries the same candidates.

### Fixed

- **Semantic search works in the Python client (Hermes).** Harrier, the embedding model, takes the last token's state as the sentence embedding, so each input must end with `<eos>`. The ONNX repo's tokenizer config leaves out `add_eos_token`, and `transformers` then drops `<eos>`, so every Python embedding was the state of the text's last word. Recall leaned on near-random similarity: on a 13-fact test vault, the right fact ranked first for 4 of 12 questions ("vegetarian" put "User is vegetarian." 11th of 13); with `<eos>` it ranks first for all 12. Near-duplicate and contradiction checks use the same embeddings, so they get better too. The TS clients (OpenClaw plugin, MCP server) already appended `<eos>`; Python embeddings now match theirs exactly (cosine 1.0000, was about 0.4), so facts written by one client are found by the other. Facts stored earlier keep their old embedding: with fixed queries they rank first for 9 of 12 questions in the same test, and every newly stored fact gets a correct embedding.
- **Asking the agent to update TotalReclaw ends with "send `/restart`", not shell commands.** The usage skill treated "upgrade" as buying Pro and said nothing about installing a newer version, so an agent asked "upgrade TotalReclaw to rc6" improvised: it installed the package, tried to restart the gateway itself (Hermes blocks that from agent sessions), wrote a restart script and told the user to run it over SSH. The skill now separates a version update (follow the guide's Update prompt) from Pro, and says how to restart: the agent can't, so in a chat app it asks the user to send `/restart`; only a terminal-CLI user gets `hermes gateway restart`.
- **Automatic recall before each turn is fast enough for Hermes again.** Hermes gives the memory provider 8 seconds to fetch context for a turn, then goes ahead without it. TotalReclaw split the user's message into trapdoor batches (about 11 for a typical chat message) and queried them one after another, and each batch carried the full encrypted fact and its embedding, so the same facts were downloaded many times: about 10 MB and 6–20 s per turn on a real vault. Most Telegram turns ran without recalled memories. Batches now return fact ids only and run in parallel (up to 6 at a time), each matching fact's payload is fetched once, and automatic recall skips embeddings it can't use (it ranks without a query vector). On the same vault, results are identical and a typical message now takes about 3 s and 1.5 MB. A slow prefetch (3 s or more) logs its duration.
- **Hermes keeps TotalReclaw on for the turn right after pairing.** Pairing writes the credentials from a separate process. Hermes asks the provider whether it is available at the start of the next turn, before the plugin re-reads its credentials, and on "no" it disabled external memory for the rest of that session with "Memory provider 'totalreclaw' is selected but reports unavailable" (until `/new`). The availability check now re-reads the credentials file first (a local read, no network).
- **Session summaries (Crystals) are written again on Hermes 0.22.** Hermes now runs the CLI and TUI as viewers of its gateway and ends the session each time the last viewer closes, so a one-shot `hermes chat -Q` turn ended a session after every turn. Each end saw one turn, below the 4-message floor, and the plugin dropped it: no summary was ever stored. Gateway chats such as Telegram had the opposite problem: Hermes stopped ending them on timers, so the end-of-session summary almost never ran. A session end too short for a summary now keeps its turns under the conversation id, so a resumed conversation keeps adding to them until one qualifies. A message that arrives after `TOTALRECLAW_SESSION_IDLE_MINUTES` of silence (default 60) first summarizes the earlier part of the same conversation. Facts were extracted as before; only the summaries were missing.
- **z.ai endpoint from Hermes' config is honoured; Coding-plan calls stay on Coding.** For a `provider: zai` config the client read only `ZAI_BASE_URL`, ignoring `model.base_url` in `~/.hermes/config.yaml` and `GLM_BASE_URL` in `~/.hermes/.env`. Coding setups landed on Coding only because it is the default, and a Standard endpoint set in either place was replaced by Coding. Both are now read (precedence: `ZAI_BASE_URL`, then `config.yaml` / `auth.json`, then `GLM_BASE_URL`, then the Coding default). A configured endpoint is no longer flipped on a 1113 "Insufficient balance" answer, which on the Coding plan is its rate limit: the call backs off on Coding instead of going to Standard. The flip still applies when no endpoint is configured.
- **Pairing through the relay sidecar now makes TotalReclaw Hermes' memory provider (#614).** Only the in-process pairing path activated it, so a default (relay) pairing left `memory.provider` unset and the guide's "pairing activates it" was wrong. Both paths now activate after a successful pairing. Both also leave another active provider (Honcho, ...) in place instead of switching it silently; the setup guide asks the user. Activation stays best-effort and never fails a pairing.
- **[#609 / #612] No more "ignoring removed env var(s): TOTALRECLAW_EXTRACTION_MODEL" at startup.** The variable was never removed and has always been applied; it was on the removed list by mistake. `TOTALRECLAW_LLM_MODEL` is still reported as removed.
- **A new account created with "Generate new" now works.** After pairing, the next plugin load replaced the recovery phrase with a derived bundle before the account was ever registered with the relay. A bundle-configured client cannot register (the bundle has no salt), so every relay call returned 401 for good, with nothing telling the user why. The pair-completion sidecar now registers the new account right after pairing, while the phrase is still on the host. The migration also registers before it swaps the phrase out, and refuses to migrate when it cannot confirm registration (relay unreachable, rate-limited, error): the install stays on the phrase path, which registers on first use, and the migration retries on the next boot. Installs already stuck in this state are not repaired automatically; re-pairing the same phrase with "Import existing" recovers them.
- **Extraction works on GLM 5.3 Flash.** The client sends `thinking: {"type": "disabled"}` to z.ai, and GLM 5.3 Flash rejects it (400, code 1210: the model always thinks), so extraction returned no facts. The client now retries once with the server default, raises the completion budget so the reasoning pass cannot crowd out the answer, and remembers the model for the rest of the process. Models that accept the flag (glm-4.5-flash) are unchanged.
- **z.ai Coding-plan rate limits no longer drop extractions.** The Coding plan reports its rate limit as 429 code 1113 "Insufficient balance", which made the client flip to the Standard (pay-as-you-go) endpoint. Without a balance there, every retry failed there too. When the other endpoint also reports no balance, the client now returns to the user's endpoint and backs off as for any 429.
- **Dropped connections are retried instead of silently returning nothing.** Transport errors other than timeouts (connection reset, DNS failure, protocol errors) fell to a catch-all that returned an empty answer with no retry, so the window was stored as having nothing to remember. They now retry with backoff like timeouts and surface as `LLMUpstreamOutageError` when exhausted.
- **z.ai content-filter refusals are named in the log.** A 400 with code 1301 now logs that z.ai's content filter refused the window, instead of a bare HTTP 400. It is still not retried: the refusal is deterministic for the same text.

- **Installing TotalReclaw no longer breaks `hermes chat` on Hermes 0.22.** `websockets` was capped at `<14`, so installing into Hermes' environment downgraded its websockets 15.0.1 to 13.x. Hermes' gateway client passes `proxy=`, which websockets added in 14, so every `hermes chat` then failed with `Gateway connection failed; no local fallback (TypeError)`. The cap is gone (`websockets>=12.0`); the pair flow only uses `connect`/`send`/`recv`/`close` and its tests pass on websockets 15 and 17.
- **TotalReclaw's tools load on Hermes 0.22 without activating the memory provider first.** Hermes 0.22 classifies an entry-point plugin by scanning its module source for memory-provider markers, and a comment in `totalreclaw/hermes/__init__.py` named the provider base class. The plugin was treated as an exclusive memory provider and its tools, `totalreclaw_pair` included, were skipped until `memory.provider` was `totalreclaw`, so a fresh install could not reach account setup. The marker is gone and a test keeps it out. On Hermes 0.22 the plugin still has to be enabled once (`hermes plugins enable totalreclaw`); the setup guide now does this. When the memory provider is also active, its sidecar no longer registers the tools and hooks a second time (every hook fired twice).
- **`activate-memory-provider` no longer corrupts Hermes 0.22's `config.yaml`.** The `memory:` block was found with a regex that stopped at the first blank line. Hermes 0.22's config has blank lines and comments inside the block, so `user_profile_enabled` was not found and a second copy was appended. Hermes then rejected the whole file ("found duplicate key") and ran on default settings, dropping the user's model and provider. The block is now edited structurally: keys are replaced in place (comments kept), the result is parsed before it is written (duplicate keys rejected), and the write is atomic. Re-running `totalreclaw activate-memory-provider` also repairs a config an older version corrupted. Pairing uses the same code.
- **`totalreclaw memory-status` reports the provider Hermes itself wrote.** `hermes config set memory.provider …` puts the key at the end of the `memory:` block, after blank lines, where the old reader never looked, so it reported `none`.
- **The Hermes sidecar's self-heal reinstall now installs a working, stable package.** It used to run `sys.executable -m pip install --pre totalreclaw`. On Hermes 0.22 that interpreter is Hermes' bundled Python, which imports its dependencies from a separate managed venv: the package landed where the gateway does not import from, dependencies such as `httpx` were skipped as already installed, the newest pre-release was installed onto production installs, and it reported success while `import totalreclaw` still failed. The self-heal now installs into the environment the process imports from (pip's `--python`), with dependencies, pinned to the version that wrote the sidecar (a pre-release only if that version is one), and re-checks the import. The plugin rewrites the sidecar on the next gateway start after an upgrade, so installs that paired on an older version get the new self-heal and the pin follows the package.
- **A degraded Hermes install is now visible to the user.** When the package still can't be loaded, the sidecar adds a first-turn notice telling the agent that TotalReclaw memory is offline and to say so, besides the `totalreclaw_status` tool that reports the error and the exact fix command. Previously the failure only reached the gateway log.
- **Installs on Python 3.14 without a compiler.** The `totalreclaw-core` floor is now `>=2.6.1rc1`, the first release with abi3 wheels (CPython 3.10+). With only cp312 wheels, installing into Hermes 0.22's Python 3.14 built core from source, which needs Rust and a C toolchain.
- **Hermes setup guide updated for Hermes 0.22.** It finds Hermes' managed venv through `hermes --run-module site` instead of the `hermes` shebang (a `#!/bin/sh` launcher on 0.22), installs with pip's `--python` instead of uv (Hermes' uv refuses packages published in the last few days), enables the plugin, and points the git-plugin fallback at `graphprotocol/totalreclaw-hermes`.

- **`import totalreclaw` no longer breaks under an httpx 1.0 pre-release.** `httpx` is now capped at `<1`. httpx 1.0 (pre-releases on PyPI since 2026-08-31) drops `httpx.HTTPStatusError`, which 2.5.2's `RelayReadError` (#662) subclasses at import time, so `pip install --pre totalreclaw` into a venv without httpx failed on import with `AttributeError`. Existing Hermes venvs were unaffected: Hermes already pins `httpx` 0.28.x and pip keeps it.

### Changed

- **TotalReclaw now runs alongside Hermes' built-in memory instead of turning it off.** Activation (at pairing, or `totalreclaw activate-memory-provider`) sets `memory.provider: totalreclaw` and leaves `memory_enabled` / `user_profile_enabled` alone. If an activation before 2.5.3rc4 turned them off (both `false`, provider `totalreclaw`, no exclusive marker), it turns them back on, and so does the first plugin load after upgrading, once per Hermes home (a marker under `~/.totalreclaw` keeps it from overriding a later hand edit; effective at the next gateway restart). Existing users don't need to re-pair. Each reconcile pass that finds nothing to do logs `memory reconcile: no changes`, including the first one after a restart. Hermes keeps its small always-loaded profile (`USER.md` / `MEMORY.md`), and the agent still knows the basics when TotalReclaw recall is slow. `--exclusive` keeps the old behaviour and marks the two settings, so a later plain activation leaves them off.
- **New and edited built-in memory entries are mirrored into TotalReclaw.** `on_memory_write` used to copy only adds to `USER.md`. It now handles both stores (`USER.md` and `MEMORY.md`): an add is stored; an edit (replace, or a patch, which Hermes sends as a replace) stores the new text, and forgets the old fact only when the edit is clearly the same fact (normalized text similarity ≥ 0.8) and the vault holds the same text (up to three identical copies) or exactly one near-identical fact (cosine ≥ 0.92). A merge or rewrite keeps the old facts. **A removal never forgets anything:** the built-in stores are size-capped and Hermes evicts or merges entries to make room, so mirroring removals would delete long-term facts nobody asked to delete. Each removal logs `memory mirror: remove target=<t> removed from Hermes profile; kept in TotalReclaw`. The system prompt tells the agent to forget with `totalreclaw_forget` and to remove the entry from the built-in memory too. Hermes calls this inline from the memory tool, so the work runs on a background thread. Each mirrored write logs one `memory mirror: <action> target=<t> stored=<0|1> forgotten=<n>` line.
- **Built-in memory changes Hermes doesn't report are reconciled.** Hermes 0.22.5 builds its background memory review (the main writer of `USER.md` / `MEMORY.md`) with `skip_memory=True`, so those writes, like hand edits, never reach `on_memory_write`. At provider start and session end, TotalReclaw now diffs both files against a snapshot of the entries it last reconciled (`~/.totalreclaw/hermes-memory-snapshot-<id>.json`, mode 600, per Hermes home and account). It stores new entries (exact copies already in the vault are skipped) and changed ones, with the mirror's rules: a same-fact edit supersedes the old fact, a merge keeps it, and an entry removed from the files stays in the vault. The first run stores every entry once. A run does at most 50 vault operations, applies Hermes' egress scrub and threat scan first, runs on the mirror's worker, and logs one `memory reconcile: …` line. Mirrored writes keep the snapshot current, so nothing is done twice. `TOTALRECLAW_HERMES_MEMORY_RECONCILE=0` turns it off.
- **The system-prompt block sets the two memories' roles.** The built-in memory is the short per-session profile; TotalReclaw is the long-term store the agent remembers to and recalls from, and built-in writes are copied automatically, so the agent shouldn't save the same fact twice.
- **Plugin load no longer runs `hermes tools list`.** It warned when Hermes' built-in memory tool was enabled, which is now the intended state.

- **Only the user can confirm replacing an account, on the pairing page.** When an account was already set up, `totalreclaw_pair` used to return a one-time `replace_token` with its refusal and accept `replace_confirmed=true` plus that token. Agents echoed the token back and confirmed the replacement themselves. The agent now never receives anything that authorises a replacement. `totalreclaw_pair(replace=true)` only opens a replace-mode pairing session. The pairing page warns that it will replace the account on the agent, and the user must tick a confirmation box there. The gateway refuses an upload that does not carry that confirmation, before decrypting it. Before a confirmed replacement overwrites anything, the previous `credentials.json` is kept as `credentials.json.replaced-<UTC time>`, and a migration backup `credentials.json.bak` is moved to `credentials.json.bak.replaced-<UTC time>`. Needs a relay with replace mode. Against an older relay, the tool refuses, says the relay needs updating, and changes nothing; it never falls back to an agent-confirmed path. The `replace_confirmed` and `replace_token` arguments are removed. Local pair mode (`TOTALRECLAW_PAIR_MODE=local`) does not offer replacement.

## [2.5.2] — 2026-09-26

### Fixed

- **[#662] Relay read denials are no longer silent.** A monthly read-quota denial (legacy 403 `quota_exceeded` or the new 429 `read_quota_exceeded`) or a 429 rate limit from `/v1/subgraph` now raises a typed error (`RelayReadQuotaExceeded` / `RelayRateLimited`, both `httpx.HTTPStatusError` subclasses). Recall stops at the first denied query instead of firing every trapdoor batch plus the broadened search. The client pauses subgraph reads until `Retry-After` / `resets_at`, re-probing every 15 min (`TOTALRECLAW_READ_PAUSE_REPROBE_SECONDS`). Hermes auto-recall and `totalreclaw_recall` tell the user memory lookups are paused, and why, instead of reporting no memories. Writes are unaffected; pre-write dedup fails open while paused. `totalreclaw_export` no longer returns a silent partial export on relay errors, and a recall where every query fails raises instead of returning `[]`. See `docs/specs/totalreclaw/read-error-surfacing.md`.

## [2.5.1] — 2026-09-16

### Fixed

- **[#638] The Hermes MemoryProvider sidecar is now a full self-healing plugin file instead of a bare 3-line re-export stub.** The old stub had two defects: it carried no `register()` (so once it replaced a git-plugin bootstrap at `$HERMES_HOME/plugins/totalreclaw/__init__.py`, the *next* plugin reload silently dropped every `totalreclaw_*` tool + lifecycle hook), and it had no bootstrap (a Hermes runtime regeneration that recreated the venv without the pip-installed `totalreclaw` package killed the import and the plugin vanished with **no error anywhere** — Hermes does not surface an unmet `requires:`). The new `_SIDECAR_CONTENT` (rc.10 git-plugin bootstrap behaviour, ported): on `ImportError`, one bounded reinstall attempt into the RUNNING interpreter's venv (pip bootstrapped via ensurepip); if that fails the module still loads in DEGRADED mode, registering a `totalreclaw_status` tool that reports the missing package + the exact fix command. Success path re-exports `TotalReclawMemoryProvider` AND delegates `register(ctx)` to `totalreclaw.hermes.register`, plus mirrors the SKILL.md. Marker semantics unchanged (hand-edited files still refused); boxes carrying the old stub heal by re-pairing or one `install-memory-provider --force`. Recovery note added to `docs/guides/hermes-setup.md`. ([#644](https://github.com/p-diogo/totalreclaw/pull/644); end-state ownership split tracked in [#645](https://github.com/p-diogo/totalreclaw/issues/645))
- **[#637] SKILL.md `session_search` → `totalreclaw_recall` fallback guidance** — Hermes' host-level `session_search` tool (local session transcripts, limited retention) is now explicitly framed as a fallback only, never a substitute for vault recall.

## [2.4.6] — 2026-07-08

Hermes client stable (2.4.5 → 2.4.6): session-isolation + import-fidelity + provenance cycle. (Note: 2.4.5 was likewise promoted without a dated header in this file; items that shipped between 2.4.4 and this entry accumulated under `[Unreleased]` below.)

### Added

- **[#441] Per-conversation session isolation.** Parallel conversations / messenger topics each get their own buffer + turn counter + session id (keyed by the per-conversation `session_id` Hermes passes to `sync_turn` / per-turn hooks), so each mints its own Crystal instead of one mixed blob. Backward-compatible (empty slot store ⇒ legacy single-session).
- **[#443] Idle Crystal sweep.** A topic idle past `TOTALRECLAW_SESSION_IDLE_MINUTES` (default 60) crystallizes on another topic's turn (`AgentState.find_idle_slots` / `sweep_idle_slots`), so Crystals mint even when Hermes `session_reset: none` disarms the host's finalize watcher.
- **[#463] Write-side `session_id` stamp.** The active conversation's `session_id` is stamped into `metadata.session_id` on both atomic facts and the session-end Crystal (encrypted-blob only). Enables the SPA to group memories by real conversation; degrades to time-gap grouping where absent.
- **[#473] Agent-instance provenance (`agent_name`, #317).** `agent_name` (env `TOTALRECLAW_AGENT_NAME` or explicit `remember(agent_name=…)`) rides the encrypted inner blob as a top-level key so recall/export render "John (Hermes)". Additive metadata; no on-chain/subgraph schema change.
- **[#442] Update-available notice + versioned client header.** The relay serves `features.latest_stable_python`; the client compares against installed `__version__` (rc-aware) and nudges once/24h via the quota-warning channel. Kill-switch `TOTALRECLAW_DISABLE_UPDATE_NOTICE=1`.

### Changed

- **ChatGPT import line.** Conversations become import sessions (#430) with byte-capped batching + halve-on-sim-revert + 240s receipt wait (#461), hashed disclosure tokens + orphan reaping + accounting (#468), an import fix wave — deploy-state/receipt, re-import registry, provider label (#454) — and ledger hardening (#470, #480).

## [2.5.0] — 2026-08-16

Option E Phase 2 lands on Hermes: a host can be configured from a
`derived-bundle-v1` bundle instead of the BIP-39 recovery phrase, and existing
phrase-configured installs migrate to one transparently on plugin load.

**Minor, not patch.** This adds a new credential state. The four legacy
credential states keep working (`derived-bundle-v1.md` §6), so it is not major
— but `2.4.7` (the open-line patch bump left after the 2.4.6 promote) would
have understated a change to how key material is held at rest.

**Requires `totalreclaw-core>=2.6.0`** — a hard floor, newly raised from
`>=2.5.5`. `totalreclaw.bundle` delegates entirely to core's
`derive_bundle_from_mnemonic`/`parse_bundle_v1`/`validate_bundle_v1`, which
landed in core 2.6.0, and it does so with no feature-detection and no local
fallback. An older core does not fail loudly — `auto_migrate.maybe_migrate()`
catches bare `Exception` at DEBUG so plugin load can never break — so a stale
core would make the migration silently no-op forever. Hence the floor.

**Claim discipline** (design memo §3 — these travel with every Phase 2
release note):

1. *Phase 2 removes the recovery phrase from agent hosts. It does not improve
   memory confidentiality at a compromised host — the encryption key still
   materialises in RAM on every recall, and ciphertext is public on the Gnosis
   subgraph.*
2. *Until Phase 3, the provisioned signing key carries full Smart Account owner
   authority and is not revocable. Treat a leaked bundle as you would a leaked
   phrase, minus its portability.*
3. *Your recovery phrase remains your root and your only recovery path. After
   migration it no longer exists on this machine.*

**Rollback.** `pip install totalreclaw==2.4.6`, then
`mv ~/.totalreclaw/credentials.json.bak ~/.totalreclaw/credentials.json`. An
install that has already migrated to v2 is **not** readable by 2.4.6 without
that restore. `.bak` is retained unconditionally this release; its removal is
gated on #579 and is a deliberate, evidence-gated decision — never automated.

### Added

- **[#581] `derived-bundle-v1` pair-completion branch (Option E Phase 2, P2-10 — the cred-12 leaf).** `pair/remote_client.py::await_phrase_upload` now dispatches on the pair envelope's `payload_type` field: `derived-bundle-v1` decrypts the inner plaintext as a bundle (`totalreclaw.bundle.parse_bundle_v1` — every §4.7 invariant checked; a malformed bundle nacks and is never persisted), and the existing `legacy-mnemonic` (or absent) path is unchanged for every other call site. `pair/completion_sidecar.py` adds `_complete_pairing_bundle`, wired via the new optional `complete_pairing_bundle` parameter — wraps `{vault, signing}` via the keychain (or falls back to an in-file plaintext v2 write, matching P2-9's auto-migration policy), writes `credentials.json`, and activates the client via `AgentState.configure_from_bundle`. An additional host-side check rejects a bundle whose `account.chain_id != 100` (single-chain Gnosis policy) before anything is written. **Not yet reachable via live traffic**: the relay does not forward a `payload_type` field on the pair envelope yet (P2-0 pre-flight finding; plumbing tracked separately as P2-11) — this leaf is built and tested against a fixture loopback relay (`tests/test_pair_completion_bundle.py`, 9 tests: happy path lands a real keychain-wrapped v2 credential store, malformed-hex/address-mismatch/unknown-kind all reject cleanly with nothing persisted, wrong-chain rejects before any write, the legacy payload_type still completes, an unknown future payload_type nacks loudly), per the implementation spec's explicit instruction to build this leaf against a fixture provisioning half rather than live SPA/relay traffic.
- **[#581] `derived-bundle-v1` credential bundle — Hermes-side migration (Option E Phase 2, P2-5 through P2-9).** A host can now be configured from a `derived-bundle-v1` bundle (the four HKDF-derived vault keys + an owner-EOA signing key) instead of the BIP-39 recovery phrase — the mnemonic and the 64-byte seed never exist on a bundle-configured process. `totalreclaw.bundle` (new) — `DerivedBundle`/`VaultKeys`/`SigningMaterial`/`AccountRef` frozen dataclasses, `derive_bundle_from_mnemonic`/`parse_bundle_v1`/`validate_bundle_v1` delegating entirely to `totalreclaw_core`; `repr()`/`str()` redact every secret field. `credentials_wrap.py`: `wrap_bundle`/`unwrap_bundle` keyed on `__keychain__:v2:<smart_account>` (distinct namespace from v1's EOA-keyed marker — the two coexist during migration), plus `delete_secret` (new primitive, needed to drop the v1 entry post-migration). `TotalReclaw.from_bundle(bundle, ...)` constructs a client with `self._mnemonic = None`, `wallet_address`/`chain_id` resolved immediately from the bundle (zero network calls) — byte-identical vault-keyed crypto output to a mnemonic-configured client on the same vault (verified: `auth_key_hash`, cross-decryptable ciphertext, content fingerprints, all 20 LSH buckets). `register()` raises on a bundle-configured client; the internal auto-registration check silently skips it instead (the vault is already registered by the provisioning origin). `AgentState._try_auto_configure` now implements the full four-state credential precedence (env phrase > credential-provider payload, sniffed by `version` > legacy plaintext/v1-marker), with an unrecognised `version` raising loudly rather than ever silently downgrading to legacy handling. `hermes/auto_migrate.py` (new — the cred-10 leaf) runs a transparent, idempotent, lock-guarded local migration on every plugin load: resolves the existing phrase, derives the bundle, wraps it (or falls back to an in-file plaintext v2 write on a keychain-less host), atomically replaces `credentials.json` (restoring from `.bak` on any write failure), and only after the new file reads back correctly zeroes the local mnemonic reference and drops the v1 keychain entry. `credentials.json.bak` is retained unconditionally this release — the switch to immediate destruction is a deliberate, evidence-gated one-line edit in a later release (tracked #579; do not automate). Opt-out: `TOTALRECLAW_NO_AUTO_MIGRATE`. 81 new tests across `test_bundle.py`, `test_client_bundle_mode.py`, `test_state.py`, `test_auto_migrate.py`, plus extensions to `test_credentials_wrap.py` — including a load-bearing offline test proving a fact encrypted before migration decrypts correctly through the migrated, bundle-configured client. Cross-language parity (core + WASM + PyO3 bindings, the `bundle.rs` derivation itself) shipped separately in #587.
- **[internal#262] OS keychain wrap for the mnemonic at rest (cred-2).** On pair/generate/restore, desktop installs store the recovery phrase in the OS keychain (keyring, mandatory on macOS as of #558 below → Secret Service on Linux) and `credentials.json` carries only a `__keychain__:v1:<eoa>` marker — verified to fail BIP-39 validation loudly at every consumer including the Rust core, so no client can misread it as a phrase. Headless/container deploys fall back to today's plaintext behavior unchanged (`TOTALRECLAW_NO_KEYCHAIN=1` forces it); legacy plaintext files upgrade opportunistically on read (keychain store confirmed before the plaintext is replaced). Post-setup backup guidance is wrap-aware (the old `jq -r .mnemonic` advice would have backed up the marker).
- **[internal#273/#275 / cred-3] External credential provider — secret-manager injection.** `AgentState._try_auto_configure` routes credential discovery through `get_credential_provider()`, so on a headless/server host the recovery phrase can be supplied by a secret manager instead of a plaintext `credentials.json`: set `TOTALRECLAW_CREDENTIALS_PROVIDER=external` and either `TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH` (a mounted JSON file — Docker Compose `secrets:`, Kubernetes Secret `volumeMount`, systemd `LoadCredential`, HashiCorp Vault / AWS / GCP Secrets Manager) or `TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON` (inline env, for Railway / Kubernetes `envFrom` / Docker `--env-file`). Read-only by design; never silently falls back to file mode, so a misconfigured deploy fails loudly. The file-mount transport keeps the phrase out of `/proc/<pid>/environ`. Worked examples + threat model in `docs/guides/headless-deployment.md` (Phase 4 / internal#512). *(Backfilled — shipped 2026-05-28, #273/#275; the module docstring's "not yet rewired" was stale — `agent/state.py` wires it.)*

### Fixed

- **[#619, release blocker] Bundle-mode fail-closed on a billing-fetch FAILURE — the failed-call twin of #591.** #591 closed the *skipped-call* variant of the S1 junk-fact class (`from_bundle()` eagerly marking `chain_id` resolved so the billing lookup never even ran). This closes the *failed-call* variant: `resolve_chain_id()` DOES call `/v1/billing/status`, but the call itself fails (network error, timeout, non-200) — `_chain_id_fallback()` correctly preserves the bundle's own `chain_id`, but `_data_edge_address` stayed `None` regardless, and every write helper in `userop.py` treats `data_edge_address=None` as "use `totalreclaw_core`'s hardcoded default", which is the **production** DataEdge (`0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca`) — silently writing a staging/self-hosted bundle-mode host's facts onto the production vault. `resolve_chain_id()` now fails CLOSED for bundle mode (`self._mnemonic is None`) on a billing-fetch failure with no DataEdge known: it raises the new `totalreclaw.client.BundleDataEdgeUnresolvedError` (naming the risk and both remediations — make the relay reachable, or set the new `TOTALRECLAW_DATA_EDGE_ADDRESS` env override) rather than silently proceeding, and does so *before* marking `_chain_id_resolved`, so a later retry gets a clean second attempt. `TOTALRECLAW_DATA_EDGE_ADDRESS` is a new capability for the Python client (mirroring the TS clients' operator escape hatch) — scoped narrowly to this failure path for now, not a general env > billing > default precedence. Mnemonic-mode behavior is intentionally **unchanged** (pre-existing #439 best-effort semantics — proceed with the core's default DataEdge) except it now logs a loud `logger.warning` naming the production default whenever that fallback engages, so the risk is visible instead of silent. 9 new regression tests (`test_client_bundle_mode.py`: raises before any encode with the prod default never appearing in an encoded payload; raises directly from `resolve_chain_id()`; proceeds via the env override; an empty/whitespace override does not count; `test_chain_id_autodetect.py`: mnemonic mode keeps its existing fallback + logs exactly one warning naming the prod default, on both the exception and non-200 branches; no warning fires on a legitimate "successful billing response, older relay, no `data_edge_address` field" response; the env override is deliberately NOT consumed in mnemonic mode).

### Changed

- **`totalreclaw-core` floor raised `>=2.5.5` → `>=2.6.0`.** Not a preference — `totalreclaw.bundle` calls `totalreclaw_core.derive_bundle_from_mnemonic` / `parse_bundle_v1` / `validate_bundle_v1` directly, with no feature-detection and no local fallback (unlike `segment_sessions` / `parse_gemini`, which degrade gracefully to a local implementation when the installed core predates the hoist). Those three bindings ship in core 2.6.0 (#587). Because `hermes/auto_migrate.maybe_migrate()` catches bare `Exception` and logs at DEBUG so plugin load can never break, resolving an older core would not surface an error — the transparent phrase→bundle migration would simply never happen, indefinitely, with nothing above debug level to indicate it. The floor is what makes the failure impossible rather than invisible.
- **Import session segmentation: per-turn straddle-splitting (#368 Part 2,
  fact-attribution fidelity).** Building on the flat per-turn view (#466), each
  `ParsedTurn` now also carries its message-index range within its chunk
  (`chunk_msg_start`/`chunk_msg_end`, from the shared Rust core, flowing through
  PyO3/WASM). When a chunk's turns straddle a session boundary (a mid-chunk
  topic or time shift), `import_engine` splits it into per-session sub-chunks
  for extraction, so each fact lands in the session its turn actually belongs to
  — closing the last chunk-level approximation (a straddling chunk was assigned
  wholesale to its first turn's session). Non-straddling chunks extract wholesale
  (behaviour-preserving); the `_turns_from_chunks` fallback derives the same
  ranges so it also works without the core range fields. Crystal id is resolved
  by session index so a shared straddling chunk no longer collapses two sessions'
  Crystals into one. Embedding stays local (Harrier ONNX) and embed cost is
  unchanged (one embed per turn). The TS plugin/MCP import-path rewire remains
  parked (parked clients).
- **Content-aware Crystal gate.** A session used to need 4 full turns (8
  messages) before it earned a Crystal, silently dropping crisp 2-3 turn
  topical exchanges (e.g. "book the Lisbon flight, aisle seat, under $400")
  even when they produced real, storable facts. The gate is now content-aware:
  hard floor of 2 turns (`< 4` messages) never crystallizes; a 2-3 turn session
  (4-7 messages) crystallizes when it produced substance (`>= 2` stored facts);
  4+ turns always qualify (unchanged). Enforced on the auto path
  (`session_debrief`) and defended in depth in `generate_crystal` /
  `generate_debrief`. The explicit `totalreclaw_debrief` tool keeps its 4-turn
  floor (it has no stored-fact context to judge substance).
- **Platform-agnostic session-hygiene docs.** `docs/guides/hermes-session-hygiene.md`
  no longer frames per-conversation grouping around Telegram — the mechanism
  (honor the host's conversation id) works for any messenger Hermes is
  configured with (Telegram, WhatsApp, Slack, Matrix, …).

### Fixed

- **[#558] macOS keyring is now a mandatory dependency — retires the `security -w` argv-exposure fallback.** `keyring>=24` is a base dependency on darwin (a `sys_platform == 'darwin'` marker in `pyproject.toml`; a no-op install elsewhere), fast-following cred-2 (#546). Previously, macOS installs without `keyring` fell back to a `security add-generic-password -w <secret>` subprocess, which briefly exposed the phrase in the local process list during the one-time wrap (local-attacker-only, one-shot — the login keychain is per-user and the same user can already read their own keychain items at will — but cheap to eliminate). `credentials_wrap.detect_backend()` now always resolves to `"keyring"` on darwin, and the subprocess WRITE path (`_store_macos`) has been removed entirely; the READ fallback (`_load_macos`, which uses `-w` only as a stdout flag with no argv exposure) is kept, though its scope is narrower than "general recovery net" — it can only read entries written by the retired `_store_macos` path (legacy pre-#558 installs), not entries written via `keyring`'s own macOS backend, since those go through different Security-framework attribute plumbing. Linux is unaffected — `keyring` there remains an optional `totalreclaw[keychain]` extra, since the plaintext fallback on Linux is structural (no universal keychain), not a subprocess-vs-library choice.

  **Fix-round addition (review nits):** the `pyproject.toml` packaging test now asserts the actual `>=24` version floor via regex, not just presence of a darwin-marked `keyring` dependency. The `_load_macos` docstring/comments (module + function + test) were tempered to make the legacy-only recovery scope explicit rather than implying it's a general fallback for any degenerate "keyring failed to import" case.

- **Parallel conversations no longer collapse into one mixed session / Crystal.**
  The Hermes plugin kept a single process-global message buffer + turn counter +
  session id, so several conversations run in parallel through one Hermes process
  (e.g. interleaved threads in the same Telegram chat) piled every turn into one
  buffer and finalized to one **mixed** Crystal — and, because facts were tagged
  with the coarse id `on_session_start` received, unrelated conversations grouped
  under one `session_id` in the vault (even across process restarts). The plugin
  now routes each turn to a **per-conversation slot** keyed by the per-conversation
  `session_id` Hermes already passes to `MemoryProvider.sync_turn` and the per-turn
  hooks (its `self.agent.session_id`): each conversation keeps its own buffer, turn
  counter, and session id, and `on_session_finalize` crystallizes each separately —
  so even conversations interleaved in real time get clean, separate Crystals.
  Fully backward-compatible: a host that supplies no per-conversation id keeps the
  prior single-session behavior. See `docs/guides/hermes-session-hygiene.md`.
- **Per-conversation idle Crystal sweep — topics actually mint Crystals now.**
  A Crystal is born at `on_session_finalize`, but in Hermes **gateway** mode that
  hook can fire rarely or never — notably when the host's `session_reset` is
  `none` (a common config), which disarms Hermes' own idle-finalize watcher, so a
  topic the user simply stops replying to never crystallizes until a restart. The
  plugin now closes this itself: on each turn it crystallizes + retires any
  *other* conversation slot idle past `TOTALRECLAW_SESSION_IDLE_MINUTES` (default
  60), piggybacking on the active conversation's turn cadence — so each topic
  mints its own Crystal minutes after it goes quiet, independent of the host's
  `session_reset` config and without touching the live conversation. New
  `AgentState.find_idle_slots` / `sweep_idle_slots`; wired into `ingest_turn`.

## [2.4.4] — 2026-06-06

Stable line for the `totalreclaw` Python client + `totalreclaw.hermes` plugin, consolidating the 2.4.0 → 2.4.4rc7 cycle. Headline: the client is now **chain-aware** (it reads its chain + DataEdge from the relay, so the managed service's single-chain Gnosis migration needed zero client release), plus a pre-stable QA hardening pass over the install / setup / extraction / delete paths.

### Added

- **Chain-aware client.** The client reads the authoritative `chain_id` (#293, root fix #364) and `data_edge_address` (#299, root fix #366) from `GET /v1/billing/status` and writes UserOps to whatever chain + DataEdge the relay reports — no hardcoded tier→chain map. A managed-service chain change (e.g. the single-chain Gnosis cutover) now propagates with **no client release**. Old clients fall back to their built-in defaults (forward-compatible).
- **`MemoryProvider` sidecar — Path B (#234, #275).** Optional Hermes memory-provider integration unlocks the `on_pre_compress` + `on_memory_write` hooks, capturing Background-Review writes the generic plugin path can't reach.
- **Smart-import pipeline (#274).** ChatGPT / Claude / Gemini conversation imports run through a triage + chunked-extraction pipeline; standalone Gemini import guide refreshed (#249).
- **Gnosis chunked batching (#267, #268).** Import + auto-extraction batch up to 15 facts per `executeBatch` UserOp on Gnosis (~15× cost reduction), behind a boot-time chain-gate kill-switch.
- **Credential-provider abstraction + session-key signing (#273, #275, #277).** Hermes boot routes through a credential-provider; EIP-712 session-key signing + lazy-install payload (auth-hardening groundwork).
- **`totalreclaw_retype` / `totalreclaw_set_scope`** on-chain mutation tools; `session_id` on `AgentState` (uuid7, #264).

### Changed

- **Hermes docs consolidated (#300).** `SKILL.md` is now the per-turn **usage** skill (install flow removed → a one-line pointer); `hermes-setup.md` is the single canonical **install** doc. Restart guidance was validated against the Hermes source: the agent **cannot** self-restart (slash commands execute from user input only), a full gateway restart is required to bind a freshly-installed plugin, and `/new` does **not** re-scan plugins.
- **No user-facing chain names (#373).** Tier / status / upgrade copy no longer names a chain (Gnosis / Base Sepolia) — `totalreclaw_status` is the canonical source for tier + quota. The upgrade copy now states the real Pro delta (1,500 vs 250 cap + LLM-dedup), not a (now-false) chain difference.
- **Reranker v2-lenient source weights** promoted to default (via core 2.4.0, #245).
- **Install step 3 (`hermes plugins install`) is skip-by-default (#375)** — the package auto-registers via its entry point on `pip install`; the manual manifest registration is an older-Hermes fallback.

### Fixed

- **Install no longer silently runs old code (#370).** A Hermes venv without pip fell back to system `pip --user` (`~/.local`), and the venv's own bundled `totalreclaw` then shadowed it. The install step now prefers `uv pip` (handles venv-without-pip), bootstraps `ensurepip`, always `--upgrade`s, and **verifies the runtime `__version__` matches the pin**.
- **Built-in `memory` tool actually disabled on install (#371).** The `hermes tools disable memory` step is explicit again (it had been demoted to an optional note), preventing the split-brain where memories land in `MEMORY.md` instead of the encrypted vault.
- **Pair sidecar never crashes the pairing (#372).** `_configure_sidecar_logging` degrades to no-file logging when the log path isn't writable, instead of raising `FileNotFoundError` mid-handshake.
- **Forget now flips `isActive=false` on-chain (#374).** The subgraph decoder was stubbing `decay_score` to a constant `1.0`, so a tombstone's `decay_score=0` was discarded and a forget never deactivated the fact on the indexed ledger (the relay hot view dropped it, the ledger kept it). The decoder now parses the real IEEE-754 f64.
- **Auto-extraction recovers from empty cheap-model responses (#376).** When the extraction model returns empty content, the client retries once with the flagship chat model on the same endpoint (no endpoint flip), so a turn's facts aren't silently dropped.
- **Restart guidance for the `hermes chat` CLI (#379).** Standalone `hermes chat` (no gateway daemon) → exit + re-invoke (a fresh process re-discovers the plugin), not `/restart`.
- **Self-directive guard at `totalreclaw_remember` (#285); `install_memory_provider` newline-eating regex (#287, #351).**
- **CI reliability:** onnxruntime install hang + per-job timeouts (#295); embedding-model stub in the import-batching tests so the suite doesn't time out (#305).

### Notes

- **#378** (status writes-count inconsistency) and **#377** (single-shot extraction defers a turn) were determined **not to be bugs**: the relay write-counter is monotonic (an apparent decrease across calls means different test wallets / a re-register), and single-shot `hermes chat -q` correctly persists unprocessed messages for next-session drain. Both documented in the guide.

## [2.3.6rc2] — 2026-05-04

Coordinated bundle with plugin `3.3.7-rc.2`. Hermes side of the `/totalreclaw-restart` rename (issue #215, follow-up).

### Changed — rename future-wired plugin command from `restart` to `totalreclaw-restart`

The OpenClaw plugin renamed `/restart` → `/totalreclaw-restart` in 3.3.7-rc.2 because OpenClaw's plugin registry hard-rejected the bare name (`RESERVED_COMMANDS`). Hermes' command registry is independent of OpenClaw's, but we use the same namespaced name preemptively so a future Hermes wiring lands without re-rolling the docs / SKILL.md contract on both sides.

The 5-tier resolver in `totalreclaw.hermes.restart_auth` is byte-identical to 2.3.6rc1 — the matrix is name-agnostic; only the docstring + CHANGELOG mention the new target command name. When Hermes adds `register_command`, the plugin's `register()` will wire `/totalreclaw-restart` (NOT `/restart`).

### Tests

`python/tests/test_restart_auth_5_tier_2_3_6.py` (21 assertions) all pass — resolver is name-agnostic. All pre-existing Hermes tests remain green.

### Doc updates

No Hermes setup-guide / SKILL.md changes — Hermes' own built-in `/restart` is still upstream and unrelated to the plugin's rename. The setup-guide references to `/restart` continue to point at Hermes' built-in slash command (`hermes_cli/commands.py::CommandDef("restart", ...)`) since the plugin does not yet override it (no `register_command` API). When upstream Hermes ships the API and we wire `/totalreclaw-restart`, the SKILL.md contract will fork and we'll document the migration in a subsequent RC.

## [2.3.6rc1] — 2026-05-03

Coordinated bundle with plugin `3.3.7-rc.1`. Hermes side of the `/restart` 5-tier auth fallback (issue #215).

### Added — `totalreclaw.hermes.restart_auth` 5-tier auth utility

New module ships the same allow/reject matrix as the OpenClaw plugin's `skill/plugin/restart-auth.ts`. Tier order (priority high → low):

1. `commands.ownerAllowFrom` explicitly lists invoker → allow
2. `channels.<provider>.allow_from` explicitly lists invoker → allow
3. Invoker is the same identity the channel session is bound to → allow
4. `credentials.json` exists AND was paired via this same channel → allow
5. BOTH allow-from configs unset (default) AND only one user has ever messaged this gateway → allow (lone-user heuristic)

Rejection ONLY when explicit config exists and excludes the invoker.

Accepts BOTH Hermes snake_case (`commands.owner_allow_from`, `channels.<p>.allow_from`) AND OpenClaw camelCase (`commands.ownerAllowFrom`, `channels.<p>.allowFrom`) so the resolver works against either gateway's config shape.

**Wiring status:** as of `hermes-agent` 2026.4.x the plugin context API does NOT expose `register_command()` (the Hermes team has it on the roadmap — see `website/docs/guides/build-a-hermes-plugin.md` line 240). Until that lands, this module is shipped as an exported util:

- The matrix is unit-testable + version-pinned.
- When Hermes adds `register_command`, the plugin's `register()` can wire `/restart` in two lines.
- Documentation surfaces (SKILL.md, hermes-setup.md) can link the user to per-tier reasoning.

### Tests

`python/tests/test_restart_auth_5_tier_2_3_6.py` — 21 assertions covering all 5 tiers + both rejection reasons + reject-message format + camelCase/snake_case parity. All pre-existing Hermes tests remain green.

### Doc updates

- `docs/guides/hermes-setup.md` — drop the "configure `commands.ownerAllowFrom` before testing /restart" prerequisite (mirrors the plugin-side guide change). The `/restart` unauthorized fallback chain (try `/new` once, then escalate to user-prompted manual restart) remains in SKILL.md as the canonical recovery path until upstream Hermes ships `register_command`.

## [2.3.5rc1] — 2026-05-01

Coordinated bundle with plugin `3.3.5-rc.1`. SKILL.md UX hardening pass —
no Python runtime / API changes. The 2.3.4-rc.1 `/restart` autonomy +
unauthorized fallback (PR #172) and the install-ordering fix carry over
unchanged.

Pedro QA on 2026-05-01 (Telegram-channel Hermes deployment) surfaced
three UX issues with the install + setup transcript that mirror the
plugin-side findings.

### Drop the explicit-consent gate before account setup (Fix 1)

User feedback verbatim: *"do I really need to say 'yes' to continue
to the pairing/setup phase?"* The `yes/no` consent prompt was added
in PR #160 / inherited via PR #172 hardening for safety-trained-LLM
compliance. It is now redundant: the user has already consented by
pasting *"Install TotalReclaw, see <URL>"* — that IS the consent.
Adding a second gate adds friction without security value.

`SKILL.md` and `docs/guides/hermes-setup.md` Step 5 / Step 6:

- Removed the consent prompt + verbatim *"Reply `yes` to continue,
  or `no` to stop here"* line.
- Removed Step 5a / Step 6a / Step 5b / Step 6b sub-steps; Step 5
  is now a single step that hands the user the URL + PIN
  immediately after disable-memory.
- Updated the agent-instructions overview to call out *"Proceed
  directly from disable-memory to handing the user the URL + PIN
  — do NOT add a second consent gate."*
- Updated provenance preamble: *"The user already consented by
  pasting the install message; do NOT add a second consent gate
  before account setup."*

### Tighten silence rules with new forbidden phrases (Fix 2)

User feedback: *"I see a bunch of temporary commands on my Telegram
conversation which then seem to be deleted/edited by the bot as it
progresses, but it looks awful and confusing"*. Telegram bots edit
or delete interim messages mid-tool-call — *"Now installing…"*,
*"Plugin loaded. Let me verify…"*, *"I'll try…"* — and the
edit/delete dance looks broken even when the final state is correct.

`SKILL.md` and `docs/guides/hermes-setup.md`:

- New top-level rule in the silence-rules preamble: *"Emit ONLY the
  user-visible lines listed below. Do not narrate tool calls. Do
  not describe what you're doing or about to do. Errors are the
  only allowed deviation, and only as a single tight line."*
- Forbidden-vocabulary deny-list extended with the exact phrases
  Pedro saw in his 2026-05-01 Telegram transcripts: *"Let me check
  that…"*, *"Now installing…"*, *"Plugin loaded. Let me verify…"*,
  *"I'll try…"*, *"Quick fix…"*, *"One sec…"*, *"Got it, doing X…"*,
  any *"I'm going to do X"* / *"About to do X"* pre-narration.
- Expected line count for a healthy install + setup explicitly
  reduced from **6–7 lines** (rc.4) to **5–6 lines TOTAL** —
  anything more is now framed as a SKILL violation.

### Strengthen `/restart` imperative (Fix 3)

User feedback: even with rc.4's `/restart` autonomy hardening, the
agent in Pedro's QA still asked *"should I /restart"* / *"I need
permission"* before issuing the slash command. The 2.3.4-rc.1
deny-list was good but the positive rule was soft.

`SKILL.md` and `docs/guides/hermes-setup.md` Step 2:

- Restated as an explicit imperative: *"When tools are missing
  post-install, your IMMEDIATE next message must be the literal
  slash command `/restart` — nothing else. Do not narrate. Do
  not ask permission. Do not describe what /restart does. Just
  send `/restart`."*
- Deny-list extended with: *"I need permission to /restart"*,
  *"Do you authorize /restart?"*, *"Confirming before I /restart…"*,
  *"Is it OK if I restart?"*, *"I'll /restart now if that's OK"*,
  and any prose describing what `/restart` does ("This will drain
  runs and reload…") — just send the slash command.
- Unauthorized-response handling restated as a single tight line
  surfacing the underlying gate verbatim, then *"Do NOT loop
  /restart calls."* The `/new` retry is now framed as an optional
  preceding hop, not a mandatory one — some managed deployments
  strip both.

### Test coverage

- `python/tests/test_skill_md_includes_disable_memory_step.py`
  continues to pass — the rc.26 disable-memory step is preserved.
- `python/tests/test_skill_md_restart_hardening_2_3_4.py` continues
  to pass — the deny-list section heading, *"Should I /restart"*
  literal, *"Do you have a public URL"* literal, *"Let me check if
  the tool is bound"* literal, install-ordering Python-first
  contract, and user-guide mirror are all preserved (this PR adds
  to the deny-list, doesn't remove from it).
- No test pinned the *"Reply `yes` to continue"* substring or the
  Step 5a / 5b / 6a / 6b sub-step labels, so removing them does
  not break any existing pin.

### Out of scope

- No PyPI publish here — this PR opens for review only. Pedro QAs
  2.3.5-rc.1 alongside plugin 3.3.5-rc.1; PyPI publish goes through
  `publish-python-client.yml` once the bundle is GO.
- TS plugin (`skill/`), `npm-publish.yml`, `publish-clawhub.yml`,
  Hermes Dockerfile (`tools/qa-stack/hermes/` in the internal repo)
  are owned by the parallel plugin agent / cross-repo follow-ups
  — untouched here.
- Phrase-safety invariant: untouched. Dropping the `yes/no` consent
  gate does NOT relax the recovery-phrase isolation contract — the
  phrase still never crosses LLM context. Browser-side crypto and
  the `totalreclaw_pair` account-setup tool are unchanged.

## [2.3.4rc1] — 2026-04-30

Coordinated bundle with plugin `3.3.4-rc.1`. SKILL.md hardening pass —
no Python runtime / API changes. The 2.3.3-rc.1 build-time env binding
(PR #165) and the `Retry-After` honoring fix (PR #170) carry over
unchanged.

Pedro had not yet QA'd 2.3.3-rc.1 when plugin-side QA against
3.3.3-rc.1 surfaced three skill-instruction gaps. Bumping Hermes to
2.3.4-rc.1 alongside plugin 3.3.4-rc.1 lets both halves get QA'd
together. The Hermes-side gaps mirror the plugin-side findings.

### `/restart` autonomy + deny-list (Fix 1)

Plugin-side QA on 2026-04-30 (zai/glm-5-turbo against plugin
3.3.3-rc.1) showed the agent asking the user *"Should I /restart?"*
instead of issuing the slash command itself, then stalling when
`/restart` returned `"You are not authorized to use this command"`
on a Telegram-channel deployment. PR #162 (rc.4) had hardened the
restart step to "issue autonomously, never ask" but the language was
soft enough for a less-capable model to backslide.

`SKILL.md` and `docs/guides/hermes-setup.md` Step 2 now spell out:

- A **forbidden-vocabulary deny-list** for the restart step:
  *"Should I /restart?"*, *"Want me to restart?"*, *"Do you have a
  public URL?"*, *"Let me check if the tool is bound."* — these phrases
  must never appear in chat at restart-time. The agent must act, then
  announce.
- An **unauthorized fallback** when `/restart` returns *"not
  authorized"* / *"command not found"* (managed Hermes deployments
  that gate session-scope slash commands behind RBAC, or strip them
  altogether): try `/new` once (fresh session in the same gateway,
  may pick up freshly-bound tools), then escalate to a single-line
  user-prompted restart message. Do NOT loop on `/restart` after an
  unauthorized response — the gate isn't going to flip mid-session.
  This mirrors the plugin-side fix for the OpenClaw `tier: power`
  Telegram `allowFrom` auth gate (Hermes itself does not have an
  equivalent power-tier gate today, but managed-service deployments
  may impose one externally — research/hot-reload-hermes-openclaw
  notes confirm Hermes' own `/restart` is unrestricted on stock
  installs).
- The Step 4 verify-bound retry path now matches: re-issue `/restart`
  autonomously (no "should I?"), try `/new` once, then user-prompted
  restart — never loop on `/restart` after an unauthorized response.

### Install ordering — Python package first, plugin manifest second (Fix 2)

Plugin-side QA on 2026-04-30 also surfaced an install race: a
gateway-config-driven SIGUSR1 reload can fire as soon as
`hermes plugins install ... --enable` registers the manifest. If the
Python package isn't on disk by the time the reload fires, the gateway
binds the manifest with no implementations and the agent loops on the
restart step.

The new canonical order in `SKILL.md` Step 1b and
`docs/guides/hermes-setup.md` Step 1b is:

1. `"$HERMES_PYTHON" -m pip install --pre totalreclaw` — implementations land first.
2. `hermes plugins install p-diogo/totalreclaw-hermes --enable` — manifest registers second.

The `Fully manual (CLI only)` section is updated to match. Inverted-
order installs that already shipped continue to work — they just race
the reload-trigger and may need a second restart to bind cleanly.

### Test coverage

- Re-ran `python/tests/test_env_binding_and_rc_banner.py` (PR #169) —
  all 7 assertions still green; no behavior change to the
  `_HARDCODED_DEFAULT_URL` site or the RC/staging banner path.
- New `python/tests/test_skill_md_restart_hardening_2_3_4.py` pins the
  forbidden-vocabulary deny-list, the `/restart` unauthorized fallback
  prose, the `/new` retry hop, and the install-ordering note in
  SKILL.md so a future refactor can't silently regress 2.3.4-rc.1's
  hardening.
- Existing `test_skill_md_includes_disable_memory_step.py` and
  `test_hermes_plugin*.py` continue to pass — the rc.26 disable-memory
  step is preserved verbatim.

### Out of scope

- No PyPI publish here — this PR opens for review only. Pedro QAs
  2.3.4-rc.1 alongside plugin 3.3.4-rc.1 tomorrow; PyPI publish goes
  through `publish-python-client.yml` once the bundle is GO.
- TS plugin (`skill/`), `npm-publish.yml`, `publish-clawhub.yml`,
  Hermes Dockerfile (`tools/qa-stack/hermes/` in the internal repo)
  are owned by the parallel plugin agent / cross-repo follow-ups
  — untouched here.
- Phrase-safety invariant: untouched. The recovery-phrase isolation
  contract from rc.4 (no `totalreclaw setup` / `hermes setup` shell
  invocations from the agent) carries through unchanged.

## [2.3.3rc1] — 2026-04-30

Coordinated bundle with plugin `3.3.3-rc.1`. Implements the build-time
half of PR #165's environment-binding rule (RC=staging, stable=production).

### Build-time env binding (PR #165)

The Python wheel now ships with a single canonical default-URL site at
`totalreclaw.relay._HARDCODED_DEFAULT_URL`. Source-of-truth on `main`
holds the staging URL; the publish workflow sed-rewrites this single
line to production when `release-type=stable` before `python -m build`.
A pre-publish CI guard fails the workflow if the built wheel still
contains the wrong literal for the requested release type.

- Consolidated three previously-independent default-URL fallbacks
  (`relay.py`, `agent/state.py`, `cli.py`) so all of them now resolve
  through `relay._default_relay_url()`. Drift across the three sites
  was the root cause that PR #165 codified — a stable wheel could
  rewrite one site and silently skip the others.
- Workflow: new `Inject production URL (stable only)` step + new
  `Verify wheel default-URL binding matches release-type` guard step.
- User env (`TOTALRECLAW_SERVER_URL=...`) overrides always win — only
  the default changes between RC and stable.

### RC/staging session-start banner

When a user installs an RC wheel (default URL = staging) AND has not
overridden `TOTALRECLAW_SERVER_URL`, the Hermes plugin now emits a
one-shot warning banner on first `on_session_start`. Surfaced via the
existing `quota_warning` channel so the next `pre_llm_call` injects it
as `context`. Stable wheels (production default) and any explicit env
override silence the banner.

### Hermes container venv pip — upstream

User QA on Pop_OS this week observed `tr-hermes` container's
`/home/pdiogo/venv/bin/pip` missing across container wipes; every
install bootstraps via `python3 -m ensurepip --upgrade`. The
`tr-hermes` Dockerfile lives in the internal `totalreclaw-internal`
repo (`tools/qa-stack/hermes/`), not in this public repo, so the fix
is filed as a follow-up there. Workaround for users hitting it on
fresh containers: `python3 -m ensurepip --upgrade` once, then
`pip install totalreclaw` as normal.

## [2.3.1rc14] — 2026-04-24

Coordinated version bump with plugin `3.3.1-rc.14`. Two narrow bug
fixes found during rc.13 user QA on 2026-04-24.

### RC-gated QA bug tool — target-repo hardening

`totalreclaw_report_qa_bug` now refuses to file to any repo that isn't
an internal fork. rc.13 user QA surfaced agent-filed bug reports
leaking to the public `p-diogo/totalreclaw` tracker despite the tool's
default target being `p-diogo/totalreclaw-internal`. Private QA
ship-stopper detail must not reach public.

- New env var: `TOTALRECLAW_QA_REPO` lets operators point the tool at
  a private fork. Default stays `p-diogo/totalreclaw-internal`.
- New `resolve_qa_repo(...)` guard: rejects any slug that is on the
  public-repo denylist (includes `p-diogo/totalreclaw`,
  `...-website`, `...-relay`, `...-plugin`, `...-hermes`) OR does not
  end in `-internal`. Rejection happens before the `httpx.post(...)`
  call is constructed; the HTTPS POST never reaches the network.
- Regression test in `test_qa_bug_report_rc3.py` mocks the public
  slug and asserts `mock_client.post` is NEVER called.

Labels on filing unchanged — still emits `qa-bug`, `pending-triage`,
`severity:<...>`, `component:<...>`, `rc:<...>`.

### Relay pair page — PIN paste button UX

Lives in the `totalreclaw-relay` repo
(`src/routes/pair-html.ts`), not in this package — documented here
because the plugin + Python + relay all ship together as one RC
bundle. See the relay repo PR for details. The mockup at
`docs/mockups/rc13-pair-wizard/wizard.js` gets the same rewrite so the
relay sync script regenerates `/pair-preview/` from a consistent
source.

## [2.3.1rc13] — 2026-04-24

**Ship-stopper fix for rc.12.** Calling `totalreclaw_pair` from the
Hermes chat agent returned `{url, pin}` successfully, but the follow-up
browser submit hit a 502 every time. Gateway container logs surfaced
the root cause:

```
ERROR asyncio: Task was destroyed but it is pending!
task: <Task pending name='Task-56' coro=<_spawn_relay_completion_task
       .<locals>._runner() running at
       totalreclaw/hermes/pair_tool.py:209>>
Exception ignored in: <coroutine object
       WebSocketCommonProtocol.close_connection>
RuntimeError: no running event loop
```

The rc.10–rc.12 implementation opened the relay WebSocket on Hermes's
tool-invocation event loop, then used `loop.create_task(...)` to keep
awaiting on it after the tool returned. Hermes tears that loop down
as soon as the tool returns, so the background task was destroyed
mid-`ws.recv()`. The relay received no ack, timed out after 15s, and
the browser got a 502.

### Fix

The full relay pair session (WebSocket open + opened + forward +
decrypt + credentials write + ack + close) now runs on a dedicated OS
thread that owns its own `asyncio.new_event_loop()`. The WebSocket is
created **inside** the thread loop, so it is never bound to a loop
that closes. The tool body blocks only on the fast
`session/open` handshake — the browser-flow wait that follows (user
types PIN + paste phrase, ~30s median) runs fully inside the worker
thread with no dependency on the Hermes tool-call loop.

Design note: threading was chosen over "block the tool for up to the
5-minute TTL" (Option 1, unusable UX — user's chat would stall) and
over "register a persistent-task hook on plugin startup" (Option 3,
requires hermes-agent core changes, out of rc.13 scope).

### Observability

Four new structured log events trace the background thread's
lifecycle for debuggability in `docker compose logs`:

- `pair.relay_completion_started` — waiter thread spawned.
- `pair.relay_opened` — relay answered `session/open`.
- `pair.relay_decrypt_ok` / `pair.relay_decrypt_failed` — decrypt +
  `state.configure(phrase)` outcome.
- `pair.relay_ack_sent` / `pair.relay_ack_failed` — ack frame written
  to the WS.
- `pair.relay_completion_done` — thread exit, carries terminal outcome.

### Pair page UX

The pair HTML page served at `/pair/<token>` is replaced with the
rc.13 wizard UX: a typeform-style 3-step flow (PIN → phrase → done)
with 2/3/4-column responsive phrase grids, step dots, countdown, and
the preview-mode split (`/pair-preview/` stays a mockup). Local-mode
(`TOTALRECLAW_PAIR_MODE=local`) also adopts the wizard UX so a user
who hops between relay and local sees identical UX.

Four user-ratified design decisions baked in:

1. 6-cell PIN input (not a single text field) — better affordance +
   iOS `autocomplete="one-time-code"` on cell 1.
2. Returning-user tab label is "Log in" (not "Import existing").
3. Step-1 subheading is agent-generic: "Enter the 6-digit code from
   your chat to continue." — no "your agent" / "Claude" reference.
4. Paste into PIN auto-advances + auto-submits Continue when all 6
   digits are present.

Each is controlled by a single constant at the top of the wizard
script so a later UX review can flip them without hunting.

### Changed
- `totalreclaw.hermes.pair_tool`: `_spawn_relay_completion_task`
  (asyncio-task) replaced by `_run_relay_pair_on_thread`
  (thread + dedicated event loop). Tool body now uses
  `asyncio.to_thread(...)` to await the session-open handshake while
  keeping the completion phase off the caller loop.
- `totalreclaw.pair.remote_client`: ack emit logs structured
  `pair.relay_ack_sent` / `_failed` events alongside the existing
  session-completed log for grep-ability.
- `totalreclaw.pair.pair_page`: full rewrite on the wizard UX with
  parity to the relay-served page. Same crypto path (x25519 + HKDF
  + AES-GCM + `HKDF_INFO = "totalreclaw-pair-v2"`).

### Tests

- New `tests/test_pair_tool_asyncio_lifecycle.py` — regression shield
  for the rc.10–rc.12 lifecycle bug. Drives `_run_relay_pair_on_thread`
  against a delayed relay stub + asserts the ack arrives even after
  the caller-side handshake has returned. 3 test cases.
- `tests/test_pair_generate_mode.py` — rewired to mock
  `_run_relay_pair_on_thread` rather than the removed
  `_spawn_relay_completion_task`.
- `tests/test_pair_http.py` — page-title assertion updated to
  match the wizard UX ("Set up TotalReclaw" vs. the rc.12
  "TotalReclaw pairing").

## [2.3.1rc12] — 2026-04-23

**Ship-stopper fix for rc.11.** The relay-served pair page's submit
button threw `NotSupportedError: Failed to execute 'importKey' on
'SubtleCrypto': Algorithm: Unrecognized name` when the user clicked
"Seal key and finish". Root cause: `ChaCha20-Poly1305` is NOT implemented
in the Web Crypto API of Chrome / Safari / Edge (AES-GCM is the only
AEAD the spec currently exposes). rc.10/rc.11 never worked end-to-end
for any user; every pair attempt failed silently and the token expired
without logging a failure — GH issue #79.

rc.12 swaps the cipher suite from ChaCha20-Poly1305 to AES-256-GCM on
both sides (browser + gateway). Wire shape unchanged — still 12-byte
nonce, 16-byte tag, sid-bound AAD, base64url encoding. HKDF info bumped
from `totalreclaw-pair-v1` to `totalreclaw-pair-v2` so rc.11 ciphertexts
cannot collide with rc.12 keys.

### Changed
- `totalreclaw.pair.crypto`: AEAD cipher swapped from `ChaCha20Poly1305`
  to `AESGCM` (same `cryptography` package). HKDF info constant bumped.
- `totalreclaw.pair.pair_page`: browser-side AEAD call and capability
  probe updated to AES-GCM; HKDF info bumped.

### Observability
- Pair page emits phase-labelled error messages ("Key derivation failed",
  "Encryption failed", "Submit failed", "Network error", "Gateway could
  not finish pairing") instead of a single generic "Encryption failed"
  that masked the browser crypto unsupported error.
- Capability gate on page load now probes X25519 + AES-GCM + HKDF
  end-to-end (rc.10/rc.11 only probed X25519, which passed in browsers
  that still couldn't do AEAD).

## [2.3.1rc11] — 2026-04-23

Version-bump-only on the Python side — the substantive rc.11 change is in the OpenClaw plugin, which ports the universal-reachability relay-brokered pair flow from Python rc.10 to TypeScript. See `skill/plugin/CHANGELOG.md` (the `3.3.1-rc.11` entry) for the full design. The Python client's own relay client (`totalreclaw.pair.remote_client`) is unchanged from rc.10 and continues to back the Hermes `totalreclaw_pair` tool.

We coordinate the Python + plugin version bumps so the release-pipeline tracker carries both artifacts through QA as one RC bundle.

### Why a Python bump when only plugin changed

Our RC cadence publishes both registries from the same bundle. Out-of-sync version tags cause downstream confusion (the `qa-totalreclaw` skill and the release-pipeline tracker both key on a single RC-number per wave). Skipping the Python bump would leave rc.11 documented on the plugin side only; a later Hermes regression would then have to skip to rc.12 to catch up. Much simpler to bump both in lockstep.

## [2.3.1rc10] — 2026-04-23

rc.10 relay-brokered pair flow — default `totalreclaw_pair` now routes through `wss://api-staging.totalreclaw.xyz/pair/*` instead of a gateway-loopback HTTP server. Universal pair reachability: users can complete the pair flow from any browser on any device (phone, laptop, split-network setups) — no more `127.0.0.1` URL that only works when the browser shares a loopback with the gateway.

Paired with plugin `3.3.1-rc.10`, relay changes in `totalreclaw-relay` (see sibling PR), and the auto-bootstrap PR in `p-diogo/totalreclaw-hermes`.

### Generate-mode parity with import (extended in-PR 2026-04-22)

The relay-served pair page now supports **`mode=generate`** natively — the full BIP-39 English wordlist (2048 canonical words, SHA-256 `2f5eed53…3b24dbda`) is inlined into the HTML and the browser runs the standard 128-bit-entropy → SHA-256-checksum → 12-word derivation via WebCrypto. Docker / managed-host / phone users can create a fresh recovery phrase without dropping to `TOTALRECLAW_PAIR_MODE=local`.

- **`totalreclaw_pair` mode default is now `"either"`** — pair page shows a tab switcher so the user picks `Generate new` or `Import existing`. Callers can still pin `"generate"` or `"import"` to render only one panel.
- **`open_remote_pair_session(mode=...)`** — the gateway forwards the requested mode in the open frame; the relay stores it on the session and renders the matching HTML.
- **Audit log includes mode** — gateway logs `mode=generate|import|unspecified` on session completion. No phrase material ever enters the log — mode is derived from the unencrypted wire header, not the decrypted payload.

### Added

- **`totalreclaw.pair.remote_client`** — new module. Async WebSocket client for the relay-brokered pair flow:
  - `open_remote_pair_session(*, relay_base_url=None, pin=None, client_id=None)` — generate ephemeral x25519 keypair, open WSS to `/pair/session/open`, send `{type:open, gateway_pubkey, pin, client_id}`, receive `{type:opened, token, short_url, expires_at}`. Returns a `RemotePairSession` handle with the user-facing URL (including `#pk=<gateway_pubkey>` fragment).
  - `await_phrase_upload(session, *, complete_pairing)` — block on the kept-open WebSocket until the relay pushes `{type:forward, client_pubkey, nonce, ciphertext}`. Decrypts locally with the gateway's private key (same ECDH + HKDF + ChaCha20-Poly1305 primitives as rc.9), runs the caller-supplied `complete_pairing` handler, sends `{type:ack}` back, closes the WebSocket.
  - `pair_via_relay` — one-shot convenience wrapper.
- **`websockets>=12.0,<14`** runtime dep — pure Python async WebSocket client.
- **`TOTALRECLAW_PAIR_RELAY_URL` env** — override the default `wss://api-staging.totalreclaw.xyz` relay base (self-hosters can point at their own relay).

### Changed

- **`totalreclaw_pair` tool default is now relay mode.** URL now looks like `https://api-staging.totalreclaw.xyz/pair/p/<token>#pk=<gateway_pubkey>` instead of `http://127.0.0.1:<ephemeral-port>/pair/<token>`. Tool payload shape unchanged (`{url, pin, expires_at, qr_png_b64, qr_unicode, mode, instructions}`) — only the URL origin differs, so existing agents don't need updates.
- **`TOTALRECLAW_PAIR_MODE=local` preserved.** Air-gapped / offline / self-hosted users can opt back into the rc.4–rc.9 loopback HTTP flow by setting this env var; everything else stays identical.
- **Background completion task.** In relay mode, `totalreclaw_pair` returns the URL + PIN to the agent immediately, then schedules an asyncio task that blocks on the WebSocket until the user completes the browser flow (or the 5-minute TTL lapses). The task calls `state.configure(phrase)` off-loop via `run_in_executor` so the credentials.json write doesn't stall the asyncio event loop.

### Phrase-safety invariants (preserved)

- Relay is blind: the gateway's ephemeral x25519 private key never leaves the host. The relay forwards opaque ciphertext; it cannot derive the symmetric key.
- PIN is out-of-band: the user reads the PIN from agent chat and types it into the browser. The relay stores the PIN in memory only; logs carry no PIN, no ciphertext, no pubkey, no phrase.
- Session state is in-memory on the relay with a 5-minute TTL and a 30-second purge interval. Redis deferred to Phase 2 per the design blueprint.
- Backwards-compat: `TOTALRECLAW_PAIR_MODE=local` preserves every bit of the rc.4–rc.9 flow — same HTTP server, same session store, same browser page.

### Tests

- **`tests/test_pair_remote_client.py`** — 5 tests against a local websocket stub:
  - happy-path open → opened frame propagates token + URL with correct `#pk=` fragment
  - full round-trip: relay-stub encrypts TEST_PHRASE → `await_phrase_upload` decrypts + invokes `complete_pairing` → `ack` frame reaches relay
  - invalid BIP-39 phrase → `nack` sent, `complete_pairing` NOT called, `RuntimeError` raised
  - URL scheme conversion (`wss://` → `https://`, `ws://` → `http://`)
  - relay `{type:error, error:rate_limited}` → `RuntimeError("rate_limited")`
- **`tests/test_pair_tool_payload.py`** + **`tests/test_agent_tools_phrase_safety.py::TestPairToolReturnsNoPhrase`** — pinned to `TOTALRECLAW_PAIR_MODE=local` so they exercise the same assertions against the loopback path without requiring a live relay.

## [2.3.1rc9] — 2026-04-23

Ship-stopper fix for two problems in the first-run welcome banner that surfaced during the rc.8 Hermes auto-QA run against the Git-plugin install path. Both rooted in `totalreclaw.onboarding.maybe_emit_welcome`:

1. **Chat-breaker (harness regression).** When `~/.totalreclaw/credentials.json` was absent (the clean-machine case every fresh user hits), `import totalreclaw.hermes` wrote a multi-paragraph welcome banner to stdout. The QA harness invokes `hermes chat -q` and parses `session_id` from the response — the banner dominated stdout, the parser failed, every chat step in the scenario failed, the run returned NO-GO.
2. **Phrase-safety violation.** The banner told the user to `Run: totalreclaw setup`. That CLI runs an interactive prompt that echoes the recovery phrase to stdout. In an agent-driven context (`hermes chat -q`, `openclaw chat`, etc.) the agent reads stdout back into its LLM context — so the phrase would cross the LLM boundary, a vault-compromise-class violation of `project_phrase_safety_rule.md` ("recovery phrase MUST NEVER cross the LLM context in ANY form").

### Fixed (ship-stopper)

- **`python/src/totalreclaw/onboarding.py::maybe_emit_welcome` — now a no-op by default.** Preserves the function signature so existing callers (`totalreclaw.client.TotalReclaw.__init__`, `totalreclaw.hermes.register`) don't break on upgrade, but it never writes to `stream` and always returns `False`. Agent-driven setup flows through `totalreclaw_pair` (browser-side crypto, phrase-safe); user-in-terminal setup still happens via the `totalreclaw setup` CLI wizard, which emits its own prompts directly OUTSIDE any agent context.
- **`LOCAL_MODE_INSTRUCTIONS` / `REMOTE_MODE_INSTRUCTIONS` rewrite.** The constants are still exported (the CLI wizard consumes them, and cross-client parity tests lock their shape), but the `Run: totalreclaw setup` CLI hint is gone. New copy routes users to the pair flow via their agent: `"Ask your agent to 'Set up TotalReclaw' — it will walk you through a QR pairing flow. Your recovery phrase never crosses the chat."` The remote variant additionally retains the "never leaves this machine" guarantee.

### Added

- **`python/tests/test_no_stdout_on_first_run_in_agent_context.py`** — regression shield. Pins the post-fix invariants:
  - `test_maybe_emit_welcome_writes_nothing_in_agent_context` — simulates `sys.stdout.isatty() is False` + missing credentials; asserts both the explicit stream and `sys.stdout` receive zero bytes and the function returns `False`.
  - `test_maybe_emit_welcome_writes_nothing_when_explicit_stream_passed` — harness-compat scenario: an agent runtime passes its own buffer; the no-op must honour the contract regardless of stream target.
  - `test_import_totalreclaw_does_not_write_to_stdout` — reloads `totalreclaw.onboarding` under a captured `sys.stdout` and asserts bare import writes nothing.
  - `test_no_print_statement_at_module_init_time` — AST scan of `onboarding.py` body; fails on any `print(...)` / `sys.stdout.write(...)` at module scope (belt-and-suspenders against future regressions that sneak in a module-level emit).
  - `TestBannerCopyIsPhraseSafe` (3 tests) — locks the copy constants against re-introducing `Run: totalreclaw setup` / `Run: hermes setup` and asserts both still reference the pair flow.

### Changed

- **`python/tests/test_onboarding.py::TestMaybeEmitWelcome`** — rewritten to assert the new no-op contract: `test_no_op_on_first_run`, `test_no_op_when_onboarded`, `test_no_op_on_repeat_calls`. Previously these asserted the banner DID emit (which is now the thing we want to prevent).
- **`python/tests/test_onboarding.py::TestCopyConstants::test_local_instructions` / `::test_remote_instructions_contents`** — updated to assert the pair-flow copy + the `Run:` CLI hint is absent. The `recovery phrase` terminology and "never leaves this machine" security claim are preserved.

### Why auto-QA missed this earlier

rc.6 auto-QA ran against a staging relay that happened to have a populated `credentials.json` on the QA host (seeded from the rc.4 QA run), so `detect_first_run` returned `False` and the banner never emitted. rc.7 and rc.8 QA ran on a freshly re-imaged host, hit the first-run path for the first time since the welcome banner shipped in rc.1, and surfaced both problems. The new regression test exercises the first-run path directly regardless of host state.

## [2.3.1rc7, 2.3.1rc8] — SKIPPED

rc.7 and rc.8 were registry-only bumps from 2026-04-22 workflow dispatches; the git repo on `main` carried rc.6 code unchanged through both publishes. rc.9 is the first RC with a functional change after rc.6.

## [2.3.1rc6] — 2026-04-22

Ship-stopper fix for the rc.4 regression that shipped to manual QA: Hermes chat agent could not see the `totalreclaw_*` tools in its toolset even though the plugin loaded cleanly (SKILL.md surfaced, module imported). Root cause was a long-latent drift between `plugin.yaml::provides_tools` and the `ctx.register_tool()` calls in `totalreclaw.hermes.register()` — the manifest advertised `totalreclaw_pin` / `totalreclaw_unpin` as agent-facing but `register()` never wired them. The drift had been in the codebase since pin/unpin landed in 2.2.2; rc.4's phrase-safety hardening surfaced it because the user's first contact with the plugin was a fresh install hunting for `totalreclaw_pair` (which IS wired), which made the narrower missing-pin/unpin symptom mis-attributable to pair.

### Fixed (ship-stopper)

- **`python/src/totalreclaw/hermes/__init__.py` — wire `totalreclaw_pin` and `totalreclaw_unpin` into the agent tool list.** Both tool handlers (`tools.pin`, `tools.unpin`) and schemas (`schemas.PIN`, `schemas.UNPIN`) have existed since 2.2.2, and `plugin.yaml` has advertised them since that release — but `register()` never called `ctx.register_tool()` for either. Downstream effect: Hermes chat agents could not pin or unpin memories (the manifest said the tools existed, the register body disagreed, the register body won). Fix is 2 new `register_tool` calls mirroring the existing pattern.

### Added

- **`python/tests/test_hermes_plugin_manifest_parity.py`** — regression shield. Parses `plugin.yaml::provides_tools` and asserts every advertised tool has a matching `ctx.register_tool(name=...)` call during `register()`. Fails on rc.4 / rc.5 (pin + unpin missing from register body); passes on rc.6. Three related assertions: manifest is parseable, pair tool is both advertised + registered, phrase-unsafe tool names are not registered.

### Changed

- **`python/tests/test_hermes_plugin.py`** — updated `TestRegister.test_register` expected tool count (10 stable / 11 RC → 12 stable / 13 RC) and added explicit `totalreclaw_pin` / `totalreclaw_unpin` name assertions.

### Why auto-QA missed this

The rc.4 auto-QA "assertion 5" claimed pin/unpin worked — but that verification happened via a natural-language chat request on the **OpenClaw** plugin (which shares the same `credentials.json` as Hermes, making on-chain writes indistinguishable between clients). Auto-QA never asked the Hermes chat agent to pin/unpin, and its Hermes tool enumeration compared `register()`'s output against a hard-coded list that also omitted pin/unpin — so both sides drifted together away from `plugin.yaml`. The new parity test closes the gap at the choke-point: the manifest is the single source of truth for what the plugin advertises; `register()` must match it.

## [2.3.1rc5] — 2026-04-22 — SKIPPED

rc.5's QR-display work (PR #76, branch `fix/plugin-3.3.1-rc.5-qr-display`) remained unmerged when the rc.4 regression was escalated. rc.6 lands on top of rc.4 main with the narrow tool-registration fix; rc.5's QR display rebases onto rc.6 as a follow-up (see PR #76 coordination comment).

## [2.3.1rc4] — 2026-04-22

Phrase-safety hardening + console-script collision fix. Paired with plugin `3.3.1-rc.4`. This release introduces architectural enforcement of the "recovery phrase MUST NEVER cross the LLM context" rule by porting the OpenClaw plugin's QR-pair flow to Hermes Python and removing every phrase-generating agent tool.

### Fixed (ship-stopper)

- **`pyproject.toml` — removed the `hermes = "totalreclaw.hermes.cli:main"` console script.** rc.3 shipped with this entry, which OVERWROTE the upstream `hermes-agent` CLI on `pip install totalreclaw`. Users hit `hermes gateway → argument command: invalid choice: 'gateway' (choose from setup)`, the Docker container restart-looped, the TR plugin never loaded, and zero memories were extracted. rc.4 drops the colliding binary — only `totalreclaw = "totalreclaw.cli:main"` remains. Users on rc.3 whose `hermes` binary was overwritten can restore it via `pip install --force-reinstall hermes-agent`.

### Added

- **`totalreclaw.pair`** — new module. x25519 ECDH + HKDF-SHA256 + ChaCha20-Poly1305 AEAD. Ports `skill/plugin/pair-crypto.ts` to Python via the `cryptography` library. Includes:
  - `totalreclaw/pair/crypto.py` — `generate_gateway_keypair`, `compute_shared_secret`, `derive_aead_key_from_ecdh`, `aead_decrypt`, `encrypt_pairing_payload`, `decrypt_pairing_payload`, `compare_secondary_codes_ct`. Constants (HKDF info, AEAD key/nonce/tag lengths) match the TS module so a ciphertext produced by either side decrypts on the other.
  - `totalreclaw/pair/session_store.py` — atomic TTL-evicted session store at `~/.totalreclaw/pair-sessions.json` (mode 0600). `.lock` sentinel via `O_CREAT | O_EXCL`. Stale-lock break at 30 s. Schema parity with the TS store: same field names on-disk (camelCase), same status values (`awaiting_scan` / `device_connected` / `consumed` / `completed` / `expired` / `rejected`), same TTL bounds (5-60 min, default 15), same 5-strike secondary-code lockout.
  - `totalreclaw/pair/http_server.py` — stdlib `http.server` pinned to `127.0.0.1`. `GET /pair/<token>` serves the self-contained pair page; `POST /pair/<token>` accepts `{v, sid, pk_d, nonce, ct, pin}`, verifies PIN constant-time, decrypts, calls the caller-supplied completion handler, returns 204. CSP locked down, no-store cache, no LAN exposure.
  - `totalreclaw/pair/pair_page.py` — browser HTML with inline crypto (x25519 + ChaCha via WebCrypto). No CDN, no external scripts. Refuses to run on browsers that lack WebCrypto x25519 (Safari <17.2, Chromium <118).
- **`totalreclaw.hermes.pair_tool`** — `totalreclaw_pair` agent-tool handler. Returns `{url, pin, expires_at, mode, instructions}`. No phrase-adjacent data in the payload. Spawns (or reuses) a module-singleton background HTTP server on the first call.
- **`cryptography>=42.0`** runtime dep. OpenSSL-backed; provides `ChaCha20Poly1305` + `X25519PrivateKey`.

### Removed (phrase-safety enforcement — BREAKING for agent tool callers)

- **`totalreclaw_setup` agent tool — REMOVED.** rc.3 accepted a `recovery_phrase` tool argument (phrase-in via LLM tool-call payload) AND on phrase-less invocations GENERATED a fresh BIP-39 mnemonic and RETURNED it in the JSON response (phrase-out). Either path is a vault-compromise-class violation of `project_phrase_safety_rule.md`. The underlying `tools.setup` function stays in the module for CLI delegation (`totalreclaw setup` -> `hermes.cli.run_setup`) and test compat, but is NO LONGER registered as an agent tool. Agents route through `totalreclaw_pair` instead.
- Error messages in `tools.py` that previously pointed agents at `totalreclaw_setup` now point at `totalreclaw_pair`.

### Changed

- **`hermes/SKILL.md` — RULE 0 rewritten.** Now states the absolute rule ("phrase MUST NEVER cross the LLM context") and enumerates forbidden patterns (running `totalreclaw setup` / `hermes setup` via shell tool, passing phrase as tool-call arg, generating phrase in-chat, echoing pasted phrase, asking user to paste). RULE 1a rewritten around `totalreclaw_pair` as the canonical agent setup surface. RULE 5 (remote setup) collapsed into RULE 1a — QR pair is now the default for ALL users, not just remote/headless.
- **`hermes/plugin.yaml` — tool list updated.** `totalreclaw_setup` and `totalreclaw_onboarding_start` removed; `totalreclaw_pair` added.
- **`docs/guides/hermes-setup.md` — QR pair flow is now the default.** CLI wizard (`totalreclaw setup`) relegated to an "if you prefer local-terminal setup" subsection with a prominent "do NOT run this through an agent shell" warning.

### Tests

- **`tests/test_pair_crypto.py`** — 22 tests. Round-trip encrypt/decrypt, tamper rejection, sid binding, wrong-key rejection, constant-time PIN compare, RFC 5869 HKDF vector parity.
- **`tests/test_pair_http.py`** — 11 tests. Spins up the embedded server; asserts happy path (204 + completion), PIN mismatch (403), expired session (410), unknown token (404), tampered ciphertext (400). Also validates the `GET` pair page (CSP, cache-control, content).
- **`tests/test_agent_tools_phrase_safety.py`** — 5 tests. Enforces the phrase-safety contract: forbidden tool names NEVER registered, `totalreclaw_pair` IS registered, pair schema has no phrase-adjacent params, pair tool return value contains no phrase-adjacent keys.

## [2.3.1rc3] — 2026-04-22

Hermes-side companion to the plugin `3.3.1-rc.3` wave. Paired fixes for the two zai endpoint paths, a bigger retry budget, AA25 nonce serialisation, a new RC-gated bug-report tool, and two SKILL.md addendums. All prior rc.1 + rc.2 fixes preserved.

### Changed

- **`agent/llm_client.py` — configurable `ZAI_BASE_URL` + auto-fallback on "Insufficient balance" 429.** GLM Coding Plan keys hitting STANDARD (and PAYG keys hitting CODING) return HTTP 429 with body `"Insufficient balance or no resource package. Please recharge."`. rc.3: (a) accepts `ZAI_BASE_URL` env override via `get_zai_base_url()`; (b) auto-detects the error body in `chat_completion` and flips CODING ↔ STANDARD once per call (logged at INFO). SKILL.md updated with setup guidance ("GLM Coding Plan → leave unset; PAYG → set `ZAI_BASE_URL=https://api.z.ai/api/paas/v4`").
- **`agent/llm_client.py` — retry budget 3 attempts × 5/10/20s → 5 attempts × 2/4/8/16/32s.** rc.1/rc.2 QA: 5–9 of 10 extraction windows returned 0 facts against multi-minute upstream 429 storms. rc.3: total ~62s budget configurable via `TOTALRECLAW_LLM_RETRY_BUDGET_MS` env. On exhaustion raises new `LLMUpstreamOutageError` (with `attempts` + `last_status`) instead of returning `None` so callers can distinguish transient outages from parseable-empty responses. Non-retryable HTTP errors (401/403/404) re-raise as `httpx.HTTPStatusError` unchanged.
- **`userop.py` — per-account `asyncio.Lock` on UserOp submission.** rc.2 logged 16 AA25 nonce-conflict events from concurrent `build_and_send_userop{,_batch}` calls racing at `get_nonce(sender, 0)`. rc.3 serialises per-`sender` with `_get_sender_lock(sender)` so only one UserOp submission is in flight per Smart Account at a time. Existing AA25 retry with fresh nonce remains unchanged. Symmetric to the plugin-side `withSenderLock`.

### Added

- **`totalreclaw_report_qa_bug`** (RC-gated tool) — lets the Hermes agent file structured QA-bug issues to `p-diogo/totalreclaw-internal` during RC testing. Registered only when `totalreclaw.__version__` is a pre-release RC (PEP-440 `rcN` or SemVer `-rc.`). Handler POSTs to GitHub REST API using `TOTALRECLAW_QA_GITHUB_TOKEN` (or `GITHUB_TOKEN`). All free-text fields run through `redact_secrets()` fail-close: BIP-39 phrases, `sk-*` / Anthropic keys, `AIzaSy*` Google keys, Telegram bot tokens, bearer-auth headers, 64+ char hex blobs, 0x-prefixed private keys, qualified `token=`/`secret=` values. Naked UUIDs (fact ids) and 40-char commit SHAs are preserved. Stable builds never expose the tool.
- **`totalreclaw/hermes/qa_bug_report.py`** — pure-logic module. Exports `is_rc_build`, `redact_secrets`, `validate_args`, `build_issue_body`, `post_qa_bug_issue`, `report_qa_bug`, `SCHEMA`.
- **`tests/test_llm_client_rc3.py`** — 23 tests for zai auto-fallback (CODING→STANDARD, STANDARD→CODING, both-fail surfaces outage, non-zai URLs skip fallback), `LLMUpstreamOutageError` surfacing on 503/timeout exhaustion, retry-budget short-circuit.
- **`tests/test_qa_bug_report_rc3.py`** — 32 tests covering redaction corpus, validation, body builder, POST success + HTTP failure + invalid-args.
- **`tests/test_nonce_serialization_rc3.py`** — 5 tests for per-sender `asyncio.Lock` behaviour.

### SKILL.md

- **RULE 3a — First-person queries ALWAYS trigger recall.** rc.2 debug found the agent skipped `totalreclaw_recall` in 5/5 attempts on "Where do I live?". New hard rule: any first-person factual query ("where do I…", "my [noun]", "do I…") calls recall first. If recall returns 0, say so — don't invent.
- **RULE 10 — Filing QA bugs (RC builds only).** New section with the four triggers (repeated tool failure, user friction, setup errors, docs-vs-reality). Offer to file, never auto-file, never the same bug twice.
- **zai provider configuration** — new section under RULE 9 documenting the two endpoints and when to set `ZAI_BASE_URL`.

## [2.3.1rc2] — 2026-04-22

Follow-up RC for UX gaps flagged by Pedro's agent (Hermes) during
parallel Telegram testing alongside the plugin 3.3.1-rc.1 QA. Ships as
part of the unified rc.2 wave (plugin 3.3.1-rc.2 + Hermes 2.3.1rc2).
All 2.3.1rc1 work is preserved.

### Added

- **`totalreclaw` standalone CLI** (new console script). Users who
  install `pip install totalreclaw` outside of Hermes now have a
  first-class entry point. Two subcommands:
    - `totalreclaw setup` — delegates to the shared `hermes setup`
      wizard so both binaries behave identically. Default silent-save
      mode (see below) + optional `--emit-phrase` opt-in.
    - `totalreclaw doctor` — health check across 7 dimensions
      (credentials exist + parse, mnemonic valid, Smart Account
      resolved/cached, embedding model cached, LLM provider keys
      present, Hermes plugin registered, relay reachable). Coloured
      output when stdout is a TTY; exit 0 = healthy, 1 = warnings,
      2 = setup not started.

- **Post-install onboarding pointer** — when users run `totalreclaw`
  with no subcommand on a setup-less machine, they see a helpful
  "run `totalreclaw setup`" message instead of a bare argparse help.

- **Eager Smart Account resolution in `hermes setup` / `totalreclaw
  setup`** — after writing credentials.json, the wizard derives the
  CREATE2 Smart Account address via a one-shot RPC call and merges it
  back into credentials.json as `scope_address`. Means subsequent
  status / doctor / agent-tool calls see the real address instead of
  "pending". Best-effort: a missing network is non-fatal and prints a
  warning pointing at the "will be derived on first remember/recall"
  fallback.

- **Embedding-model download progress banner** (`embedding.py`) —
  before the first call to Harrier, we print a single-line stderr
  banner: `[TotalReclaw] Downloading embedding model from HuggingFace
  (~216 MB, one-time)…`. We also enable huggingface_hub's built-in
  progress bar so users see bytes moving. Suppressable via
  `TOTALRECLAW_QUIET_EMBEDDING_BANNER=1` for CI.

- **Hermes plugin SKILL.md** (`python/src/totalreclaw/hermes/SKILL.md`)
  — agent-directive document shipped with the plugin. Tells the agent
  exactly when to call each tool + enforces RULE 0 (recovery-phrase
  handling). Replaces the ambiguity in rc.1 where the agent (a) didn't
  know it had setup authority via `totalreclaw_onboarding_start`, and
  (b) occasionally echoed phrases back despite the security rules.

- **`totalreclaw_onboarding_start` entry in plugin.yaml** — was
  implemented in `tools.py` for rc.1 but not listed in the plugin
  manifest. Agents now discover it via the standard plugin surface.

### Changed

- **Silent-save by default in `setup` generate flow.** Pedro's agent
  flagged in the Hermes Telegram QA that rc.1 printed the generated
  BIP-39 phrase to stderr in a 4x3 grid — "for a secrets management
  plugin, this feels ironic". Terminal recordings, screen-shares, and
  shoulder-surfers defeat the E2EE promise. rc.2 default: the phrase
  is written to credentials.json (mode 0600), NEVER displayed. The
  post-setup banner points the user at
  `cat ~/.totalreclaw/credentials.json | jq -r .mnemonic` for
  retrieval when they need it. Behaviour change is gated by a new
  `--emit-phrase` flag for power users who genuinely want the rc.1
  4x3-grid + last-3-words-confirmation flow.

- **`LOCAL_MODE_INSTRUCTIONS` / `REMOTE_MODE_INSTRUCTIONS`** now
  mention both `totalreclaw setup` (standalone) and `hermes setup`
  (Hermes-specific) so users know which binary to run based on how
  they installed.

### Preserved from rc.1

All of the 2.3.1rc1 onboarding work carries forward:
- `detect_first_run`, `maybe_emit_welcome`, canonical copy constants.
- `hermes setup` wizard (restore + generate branches, non-TTY
  tolerance, overwrite confirmation).
- `totalreclaw.onboarding` first-run sentinel.
- All existing tools, hooks, and the Retrieval v2 Tier 1 reranker.

## [2.3.1] - 2026-04-20

First-run onboarding UX parity with plugin 3.3.0. Users switching between
OpenClaw (plugin) and Hermes (Python) now see the same welcome, the same
branch question, and the same canonical "recovery phrase" terminology.

### Added

- `totalreclaw.onboarding` (new module): synchronous, no-network
  first-run detection + welcome copy.
  - `detect_first_run(credentials_path)` — returns ``True`` when the
    credentials file is missing, empty, malformed, or lacks a
    recognised credentials key. Accepts both canonical ``mnemonic``
    and legacy ``recovery_phrase`` keys on read (same back-compat
    pattern as ``agent/state.py``).
  - `build_welcome_message(mode)` — renders the full welcome +
    branch-question copy for either ``local`` or ``remote`` mode.
  - `detect_mode(relay_url)` — classifies the invocation context from
    ``TOTALRECLAW_SERVER_URL`` / loopback hostnames / explicit
    ``TOTALRECLAW_LOCAL_GATEWAY`` env flags.
  - `maybe_emit_welcome(...)` — once-per-process emission guarded by
    a module-level flag AND a best-effort sentinel file at
    ``~/.totalreclaw/.welcome_shown`` so repeat command invocations
    for a first-run user who deferred setup don't re-spam the banner.
  - Verbatim copy constants exported at module level:
    ``WELCOME_MESSAGE``, ``BRANCH_QUESTION``, ``LOCAL_MODE_INSTRUCTIONS``,
    ``REMOTE_MODE_INSTRUCTIONS``, ``STORAGE_GUIDANCE``,
    ``RESTORE_PROMPT``, ``GENERATED_CONFIRMATION``. Tests assert
    byte-identity so future cross-client drift is caught.

- `hermes` CLI (new console script via ``[project.scripts]``) —
  interactive onboarding wizard mirroring plugin 3.3.0's
  ``openclaw totalreclaw onboard``:
  - `hermes setup` subcommand — asks the branch question, then
    branches into a restore flow (12-word paste, BIP-39 checksum
    validation via ``eth_account.Account.from_mnemonic``) or a
    generate flow (fresh 12-word phrase, prints STORAGE_GUIDANCE
    before showing the phrase grid, prints GENERATED_CONFIRMATION
    after a last-3-words confirmation challenge).
  - Overwrite guard: if credentials already exist, the wizard
    prompts ``Account already set up at <path>. Overwrite? [y/N]``
    and defaults to ``N``.
  - Phrase banner goes to stderr so ``hermes setup > log.txt`` does
    NOT capture the phrase into the log.
  - Non-TTY stdin is tolerated (scripted installers work) but the
    restore flow prints a clear warning that the phrase was visible.

### Changed

- `TotalReclaw.__init__` now accepts a ``suppress_welcome`` kwarg and
  emits the 2.3.1 welcome message the first time a client is
  constructed on a machine without credentials AND without an explicit
  ``recovery_phrase`` / ``mnemonic`` argument. The welcome surface
  points the user at ``hermes setup``. Backward-compatible: callers
  who pass a phrase never see the welcome, and ``suppress_welcome=True``
  opts out entirely.

- `totalreclaw.hermes.register(ctx)` calls ``maybe_emit_welcome`` once
  at plugin load time so Hermes-launched sessions on a clean machine
  also surface the welcome.

- `python/README.md`: updated the "End-to-end encrypted" bullet to say
  ``BIP-39 recovery phrase`` instead of ``BIP-39 mnemonic`` —
  matches the 2.3.1 canonical user-facing terminology. Internal
  variable names, docstrings, and plugin-side ``mnemonic`` references
  (e.g. ``derive_keys_from_mnemonic``) are unchanged — the sweep is
  scoped to output strings only.

- `python/pyproject.toml`: added ``[project.scripts]`` entry for the
  ``hermes`` console script, version bumped ``2.3.0`` → ``2.3.1``.

- `python/src/totalreclaw/__init__.py`: updated ``__version__``
  fallback to ``"2.3.1"`` for editable installs where
  ``importlib.metadata`` can't resolve the installed version.

- `python/src/totalreclaw/hermes/plugin.yaml`: bumped
  ``version: 2.3.0`` → ``2.3.1``.

### Tests

- `python/tests/test_onboarding.py` (new, 12 tests): detect_first_run
  across missing / empty / invalid-JSON / valid-credentials / legacy
  ``recovery_phrase``-keyed files; ``build_welcome_message`` local +
  remote contents; ``detect_mode`` env-flag + URL classification;
  module-level copy-constant parity; terminology sweep AST walker
  that asserts no ``mnemonic`` / ``seed phrase`` / ``recovery code`` /
  ``recovery key`` string literals are passed to ``print`` /
  ``click.echo`` / ``logger.warning`` / ``logger.error`` call sites
  under ``python/src/**/*.py``.
- `python/tests/test_hermes_setup_cli.py` (new, 8 tests): happy-path
  restore (mocked stdin 12 words → credentials.json written), happy-path
  generate (mocked last-3-words confirmation → STORAGE_GUIDANCE +
  GENERATED_CONFIRMATION printed + credentials written), overwrite-
  confirmation reject, invalid 12-word input rejected, non-TTY stdin
  tolerated in both flows, phrase-never-leaves-stderr assertion on the
  generate flow.

### Compatibility

- No breaking changes to public Hermes API. All existing tool
  signatures, schema shapes, and client constructor parameters remain
  unchanged. ``suppress_welcome`` is a new keyword-only parameter with
  a back-compat default.
- The welcome message is emitted AT MOST ONCE per process (module-level
  flag) AND at most once per host until the user completes setup
  (sentinel file). No new noise for returning users.

## [2.3.0] - 2026-04-19

### Changed

- **`EXTRACTION_SYSTEM_PROMPT` + `COMPACTION_SYSTEM_PROMPT` now sourced
  from the Rust core** via the new `totalreclaw_core.get_extraction_system_prompt`
  / `get_compaction_system_prompt` accessors (core 2.2.0+). The module-level
  names + exported symbols in `totalreclaw.agent` are unchanged — existing
  importers and the `test_v1_taxonomy.py` assertions keep working — but the
  literal string contents now come from a single canonical source embedded
  in `totalreclaw-core` via `include_str!`. This closes the cross-client
  prompt-drift gap that the 2026-04-18 v1 QA surfaced (NanoClaw
  `BASE_SYSTEM_PROMPT` was missing the Rule 6 meta-filter and mis-listed
  `summary` in the ADD output shape). The TS plugin still keeps a local
  copy for this release wave — the plugin consumer wire lands in a
  follow-up (plugin 3.3.0) to avoid conflicting with the parallel
  pin-atomic-batch (3.2.2) and wave2c (3.2.3) version bumps.

### Compatibility

- `totalreclaw-core>=2.2.0,<3.0.0` is now the hard dependency floor
  (was `>=2.0.0`). Pre-2.2.0 core wheels do NOT export the prompt
  accessors; `agent/extraction.py` imports them at module load so the
  floor bump is load-bearing. `pip install totalreclaw==2.3.0` will
  resolve a core 2.2.0+ wheel automatically.
- Plugin.yaml bumped to 2.3.0 (previously diverged at 2.2.1 — PR #56
  did not bump it; corrected here).
- Prompts are byte-identical to 2.2.2's literal constants. This is
  explicitly tested via the existing `test_extraction_prompt_mentions_v1_types`
  / `test_extraction_system_prompt_is_merged_topic` /
  `test_compaction_prompt_admits_floor_5` suite — assertions continue
  to pass unchanged.
## [2.2.4] - 2026-04-19

Wave 2c cleanup: expose `totalreclaw.__version__` at the package top-level
so `import totalreclaw; print(totalreclaw.__version__)` works. Sourced from
`importlib.metadata` when the package is installed, falls back to the
hardcoded `"2.2.4"` string in editable / source-tree installs where
metadata may not be available.

### Added

- `python/src/totalreclaw/__init__.py` — `__version__` exported via
  `importlib.metadata.version("totalreclaw")` with a `"2.2.4"` fallback;
  added to `__all__`.

### Tests

- `python/tests/test_version.py`: 4 assertions — non-empty string, semver
  shape, presence in `__all__`, importable via `from totalreclaw import
  __version__`.
## [2.2.3] - 2026-04-20

Pin/unpin made atomic — patch. Fixes the Hermes 2.2.2 staging QA
finding where pin operations occasionally stalled in Pimlico's
mempool mid-operation, leaving the user's fact tombstoned on-chain
with no pinned replacement ever surfacing.

### Fixed

- **Pin/unpin atomic on-chain write.** `_change_claim_status`
  (which backs both `pin_fact` and `unpin_fact`) pre-2.2.3 issued
  two sequential `build_and_send_userop` calls at nonces N and N+1:
  one for the tombstone, one for the new pinned blob. Pimlico's
  bundler occasionally accepted the nonce-N+1 UserOp (returning a
  hash) but then never propagated it past its mempool, leaving the
  user with a tombstoned old fact but no pinned replacement. This
  is observed on staging during the Hermes 2.2.2 QA pass
  (internal repo, issue #17).

  2.2.3 refactors the helper to emit a single batched UserOp via
  `build_and_send_userop_batch` (which wraps both protobuf payloads
  in one `SimpleAccount.executeBatch(...)` call). The on-chain
  shape is identical — the DataEdge contract emits one `Log(bytes)`
  event per call, and the subgraph indexes each by `(txHash,
  logIndex)` the same way as the pre-2.2.3 two-UserOp flow. What
  changes:
  - **Atomicity** — either both the tombstone AND the new v1 pinned
    blob land in the same block, or neither does. No more half-pin
    races.
  - **Nonce safety** — one nonce, one submission, one retry path.
    The AA25-retry behavior that previously applied per-UserOp now
    applies to the whole pin operation.
  - **Gas** — paymaster counts the pin as 1 UserOp rather than 2,
    and the base transaction cost is amortized across both calls.
  - **Latency** — one round-trip to Pimlico for gas + sponsorship
    + submission rather than two.

  The ordering within the batch is preserved: tombstone at index
  0, new fact at index 1 — matches `skill/plugin/pin.ts::executePinOperation`
  byte-for-byte, and plugin 3.2.2's parity test locks this in
  cross-client.

  **No API change.** `client.pin_fact()` / `client.unpin_fact()`
  signatures and return shapes are unchanged. A caller observes
  a single on-chain transaction hash instead of two, but the
  existing return contract (`{success, fact_id, new_fact_id, ...}`)
  carries no per-UserOp metadata so this is transparent.

### Added

- `python/tests/test_pin_batch_cross_impl_parity.py`: locks in
  byte-identical pin batch calldata between Python (PyO3) and
  plugin 3.2.2 (WASM) for identical pin inputs. Both paths delegate
  to the same shared-Rust `userop::encode_batch_call`, so byte
  parity is guaranteed at the ABI-encoding step — what the test
  actually guards is the pin-path payload construction (protobuf
  versions, field ordering, tombstone-vs-new-fact ordering in the
  batch).

### Changed

- `operations.py::_change_claim_status`: step 6 now calls
  `build_and_send_userop_batch(protobuf_payloads=[tombstone, new])`
  instead of two sequential `build_and_send_userop` calls. The
  docstring gains a "New in 2.2.3" block explaining the Pimlico
  mempool race.
- `pyproject.toml`: version bumped 2.2.2 → 2.2.3.

### Tests

- `python/tests/test_pin_unpin.py`: 26/26 pass. Existing assertions
  updated from "two sequential writes" (`mock_send.await_count == 2`)
  to "one batched write with two payloads"
  (`mock_send.await_count == 1` +
  `len(kwargs["protobuf_payloads"]) == 2`). Every other assertion
  is unchanged.
- `python/tests/test_wave2a_hermes_fixes.py`: 19/19 pass. The Bug
  #8 regression tests (v=4 new-fact payload, `pin_status=pinned`,
  v=3 tombstone) are preserved — they now inspect payloads inside
  the batch rather than across two separate submissions.
- `python/tests/test_pin_batch_cross_impl_parity.py`: 6/6 new
  tests pass.
- Full suite: 680 passed, 10 skipped, 1 xfailed — all pre-existing
  green.

### Related

- Plugin 3.2.2 (`skill/plugin/CHANGELOG.md`): matching parity test
  + cross-client byte-identity lock-in. No plugin code changes
  required (the plugin's pin path has been batched since 3.0.0).

## [2.2.2] - 2026-04-20

Wave 2a Hermes fix-up. Three bugs from the 2.2.1 VPS QA
([internal#14](https://github.com/p-diogo/totalreclaw-internal/pull/14),
`docs/notes/QA-hermes-RC-2.2.1-20260420.md`) — each would have been a
ship-stopper if left in a public release:

### Fixed

- **Bug #4 (HIGH) — `auto_extract` reads Hermes `config.yaml`.**
  Pre-2.2.2's `auto_extract` + post-extraction pipeline required
  `OPENAI_MODEL` to be set as an env var even when
  `~/.hermes/config.yaml` already carried `provider: zai` +
  `model: glm-5-turbo`. The 2.0.2 "fix" only wired the Hermes
  reader into the hooks layer; the generic `detect_llm_config` still
  read env vars exclusively, and the YAML reader expected a NESTED
  `model: {provider, model}` shape while Hermes actually writes
  top-level `provider:` + `model:` keys. 2.2.2:
  - `agent/llm_client.py::read_hermes_llm_config` handles BOTH YAML
    shapes and scans `$HERMES_CONFIG` → XDG → `~/.config/hermes/` →
    legacy `~/.hermes/`. Emits a WARN-level log line identifying the
    config path the model came from.
  - `detect_llm_config()` falls through to the Hermes reader when no
    env vars resolve. This is the path `extract_facts_llm` hits when
    no explicit `llm_config` is passed.
- **Bug #7 (SHIP-STOPPER) — `credentials.json` key parity with plugin 3.2.0.**
  Python pre-2.2.2 wrote `{"recovery_phrase": ...}` at
  `~/.totalreclaw/credentials.json`; plugin 3.2.0 writes
  `{"mnemonic": ...}` on the same canonical path. Cross-agent
  portability — a user switching from Hermes to OpenClaw without
  re-onboarding — was silently broken. 2.2.2:
  - `agent/state.py::_extract_mnemonic_from_creds` helper accepts
    BOTH keys on read, prefers canonical `mnemonic` when both present.
  - `configure()` write path now emits canonical `mnemonic` for
    fresh writes. Preserves legacy `recovery_phrase` shape when an
    existing file carries ONLY that key for the same mnemonic — no
    silent migration on touch.
  - Canonical decision documented in
    `docs/specs/totalreclaw/flows/01-identity-setup.md`.
- **Bug #8 (MEDIUM) — `pin_fact` emits v=4 `MemoryClaimV1` with `pin_status`.**
  Pre-2.2.2's `pin_fact()` wrote a v=3 tombstone but no companion v=4
  pinned claim — a pinned fact was invisible on the subgraph, so
  cross-client pin awareness was broken (other clients couldn't see
  the pin and the Tier-1 reranker's pin-aware ranking never fired).
  2.2.2 ports `skill/plugin/pin.ts::executePinOperation`:
  - `claims_helper.py::build_canonical_claim_v1` gains a
    `pin_status` parameter (validated against
    `VALID_PIN_STATUSES = ("pinned", "unpinned")`).
  - `operations.py::_change_claim_status` now always emits a fresh
    v1.1 blob (long-form `text`/`type`/`pin_status`/`superseded_by`)
    regardless of whether the source fact was v0 short-key or v1.
    New `FactPayload.version` is set to `PROTOBUF_VERSION_V4` so the
    outer protobuf tags the write as v1 taxonomy. Tombstone stays at
    v=3 (matches plugin behavior).
  - New `_project_source_to_v1` helper mirrors the plugin's
    `projectToV1` function-for-function — v0 sources upgrade on the
    fly (short-key `c` → v1 `type`, `sa` heuristics → v1 `source`).

### Tests

- `tests/test_wave2a_hermes_fixes.py`: 19 new tests — 7 Bug #4, 7 Bug #7
  (5 parity + 2 cross-client), 3 Bug #8, 2 cross-client portability.
- `tests/test_pin_unpin.py`: 2 tests updated to assert on the new v1.1
  long-form shape (prior assertions encoded the buggy pre-2.2.2
  short-key contract).
- Full Python suite: 678 passing, 10 skipped, 1 xfailed — no regressions.

### Known limitations

- The installed `totalreclaw-core==2.1.0` PyPI wheel doesn't round-trip
  the v1.1 `pin_status` field through `validate_memory_claim_v1` (the
  Rust struct has it; the serde emit drops it). 2.2.2 reattaches
  `pin_status` after validation — same pattern as `schema_version` and
  `volatility` — so the fix ships independently of core. A future
  `totalreclaw-core` release (2.1.1 on npm already; PyPI pending) will
  round-trip the field natively and the reattach becomes a no-op.

## [2.2.1] - 2026-04-19

Wire `auto_extract` to `remember_batch`; realizes the ~8x extraction latency win
from 2.2.0. No new public API — internal call-site change only.

### Changed

- `agent/lifecycle.py::auto_extract` now submits ADD/UPDATE facts via
  `client.remember_batch()` in chunks of 15 instead of looping
  `client.remember()` per fact. DELETE and NOOP actions are unaffected.
  For a 15-fact extraction cycle this drops relay round-trips from 15
  separate UserOperations to 1, matching the ~60s → ~8s latency projection
  from the Gap 3 notes in 2.2.0.
- Per-fact error granularity is preserved: if `remember_batch` returns
  fewer IDs than facts, the missing ones are logged at WARNING level so
  the caller can diagnose. If the whole batch fails, each fact is logged
  individually.
- UPDATE tombstones (`client.forget(existing_fact_id)`) are still issued
  individually after the batch that stored the replacement, preserving the
  same ordering guarantee as the old loop.

### Tests

- +3 new tests (`tests/test_auto_extract_uses_batch.py`):
  `test_auto_extract_5_facts_calls_remember_batch_once`,
  `test_auto_extract_20_facts_calls_remember_batch_twice`,
  `test_auto_extract_partial_failure_logs_failed_facts`.
- Updated `tests/test_v1_hooks_integration.py` and
  `tests/test_hermes_plugin.py` to assert on `remember_batch` instead of
  `remember` for the auto-extraction path.
- Full suite: 640 passing, 9 skipped, 1 xfailed.

## [2.2.0] - 2026-04-19

Hermes parity Gap 3: client-side batching. Drops 15-fact extraction
latency from ~60s to ~8s by submitting one ERC-4337 UserOperation
per extraction cycle instead of N sequential ones.

### Added

- `TotalReclaw.remember_batch(facts)` — public async API that stores up
  to 15 facts in a single UserOperation via
  `SimpleAccount.executeBatch(...)`. Paymaster / bundler / inclusion
  costs paid once.
- `operations.store_fact_batch(facts, ...)` — internal batch path that
  mirrors `store_fact` per-fact (same encryption, trapdoor generation,
  v1 canonical claim, protobuf v4 wrapper), then wraps all N payloads
  into one UserOp.
- `userop.build_and_send_userop_batch(...)` — batched UserOp submitter
  mirroring `build_and_send_userop` with the same AA25/AA10 retry loop.
- `userop.encode_execute_batch_calldata_for_data_edge(payloads)` +
  `userop.MAX_BATCH_SIZE` (= 15) — thin wrappers around the Rust core's
  `totalreclaw_core.encode_batch_call`, byte-identical to the TS
  plugin's `encodeBatchCalls`.
- `tests/test_userop_batch.py` — byte-match parity fixtures for N = 1 /
  3 / 5 / 10 / 15, empty-batch + oversize-batch validation, mocked
  relay retry tests, and an optional staging-integration test (runs
  only when `TOTALRECLAW_STAGING_INTEGRATION=1`).
- `tests/fixtures/batch_calldata_vectors.{py,json}` — fixture generator
  + baked expected-calldata vectors from the shared Rust core.

### Notes

- Part of the Hermes parity roadmap
  ([`docs/plans/2026-04-18-hermes-parity-roadmap.md`][hermes-parity],
  Gap 3). Closes the UX cliff where auto-extraction after a long
  conversation appeared to freeze the agent for 45–75s.
- The `agent/lifecycle.py::auto_extract` store loop is still per-fact
  on disk in this release — wiring it to `remember_batch` lives in a
  separate follow-up so Phase A (Hermes plugin / adapters) and Gap 3
  (batching) could merge independently. The new public API is fully
  shipped and importable today.
- `encode_batch_call` in the Rust core folds a batch of 1 back to
  `execute(...)` rather than `executeBatch(...)`, so a 1-element batch
  is byte-identical to the single-fact path. No correctness penalty
  for callers that unconditionally batch.

## [2.1.0] - 2026-04-19

Phase A of the Hermes parity roadmap
([docs/plans/2026-04-18-hermes-parity-roadmap.md][hermes-parity]). Closes the
three lowest-effort / highest-visibility gaps between the Python client's
Hermes plugin and the OpenClaw + MCP reference implementations. Feature
release per semver (new public tool surface; no breaking changes).

### Added

- **`totalreclaw_upgrade` tool** (Hermes) — creates a Stripe Checkout
  session via `RelayClient.create_checkout()` and returns the URL for the
  user to complete payment for the Pro tier. Mirrors
  `mcp/src/tools/upgrade.ts`, except the Python client already knows its
  own wallet address so the tool schema has no required arguments. The
  description follows the Phase 2 (v2.0.2) style with explicit
  user-utterance hints ("upgrade to Pro", "I hit the free limit",
  "unlimited") to help the agent invoke it correctly.

- **`totalreclaw_debrief` tool** (Hermes) — explicit-invocation form of
  the session-end debrief. Reuses
  `totalreclaw.agent.lifecycle.session_debrief` (the same function the
  auto `on_session_end` hook calls), so the stored summary facts are
  indistinguishable from the auto-flow output (`type=summary`,
  `provenance=derived`, `scope=unspecified`). The tool returns the stored
  count + `fact_ids` so the agent can confirm. Short sessions
  (< 4 turns) short-circuit with a clear `skipped=true` response.

- **Mem0 import adapter** (`totalreclaw.import_adapters.mem0_adapter`) —
  structural port of `skill/plugin/import-adapters/mem0-adapter.ts`.
  Parses the three canonical Mem0 JSON shapes (dashboard export
  `{memories: [...]}`, API response `{results: [...]}`, bare array) and
  emits pre-structured `NormalizedFact`s that flow through the existing
  `ImportEngine` without LLM re-extraction. Category mapping is
  byte-identical to the TS adapter. `get_adapter('mem0')` + `list_sources()`
  now include the new source.

### Changed

- `totalreclaw.agent.lifecycle.session_debrief(state, stored_fact_texts=None)`
  now returns `list[str]` of stored debrief fact ids instead of `None` so
  the new `totalreclaw_debrief` tool can surface them back to the user.
  The auto `on_session_end` hook ignores the return value — this is a
  behaviour-compatible widening.

- `totalreclaw.hermes.plugin.yaml` version bumped `2.0.2` → `2.1.0` and
  the two new tools added to `provides_tools`.

- `hermes/__init__.py::register()` now registers 10 tools (was 8): the
  existing 8 plus `totalreclaw_upgrade` + `totalreclaw_debrief`.

### Tests

- +33 new tests (`test_upgrade_tool.py` 7, `test_debrief_tool.py` 8,
  `test_mem0_adapter.py` 18). Full suite now 637 passing, 4 skipped,
  1 xfailed.

### Notes

- Gap 3 (`remember_batch` + Python batcher) is tracked in a parallel
  agent worktree; those files (`userop.py`, `operations.py`, `client.py`,
  `agent/extraction.py`) are deliberately untouched in this release.
- The Mem0 adapter's optional live-API fetch path is intentionally
  skipped for Phase A — users export JSON from the Mem0 dashboard and
  paste or point-to it. Live-API ingestion is a potential Phase B
  follow-up.

[hermes-parity]: https://github.com/p-diogo/totalreclaw-internal/blob/main/docs/plans/2026-04-18-hermes-parity-roadmap.md

## [2.0.2] - 2026-04-18

Phase 2 of the v1.0.x stabilization wave. Plugin-layer fixes flagged by
the v1.0.0 QA run (`docs/notes/QA-V1CLEAN-VPS-20260418.md`).

### Fixed

- **Event-loop lifecycle** — `RelayClient` now caches `httpx.AsyncClient`
  per event loop so the Python client works both from Hermes's async
  runtime AND its sync-hook sidecars (`pre_llm_call`). Previous behavior
  raised "Event loop is closed" on the second loop.

- **LLM auto-detect surfaces visible errors** — when no LLM config
  resolves, `extract_facts_llm` / `extract_facts_compaction` now warn at
  WARNING level with actionable guidance, and `post_llm_call` surfaces a
  one-time quota-channel warning so the user sees an explanation in
  their next assistant turn.

- **Auto-setup detection** — rewrote `REMEMBER` / `RECALL` tool
  descriptions so the LLM prefers TotalReclaw over Hermes's built-in
  `memory` tool, and added a one-time setup-nudge when a memory-related
  message arrives before `totalreclaw_setup` has run.

- **In-batch cosine dedup** — `deduplicate_facts_by_embedding` now
  collapses near-identical facts both against `existing_memories` AND
  against earlier facts in the same extraction batch.

- **Spurious extraction of setup meta-content** — `is_product_meta_request`
  + `_filter_product_meta_facts` filter "set up TotalReclaw" / "install
  the memory plugin" utterances before they reach the vault as "user
  preferences". Genuine preferences still pass through.

- **Export / session-id / chain-id auto-detect** — export path, session
  header forwarding, and Pro-tier chain-100 auto-detect all stabilized.

## [2.0.1] and earlier

See git history — pre-v1 stabilization patches.
