# OpenClaw plugin: extraction that does not lose memories (#929, #930)

Status: draft design. Scope: the OpenClaw plugin. One small rule goes into core.

## Facts this design rests on

Read from the plugin code and the `openclaw@2026.12.12` package docs. Not checked on a live host.

- A hook timeout only ends the host's wait. The plugin's work continues (`docs/plugins/hooks.md`).
- `agent_end`, `before_compaction` get 30 s by default. `gateway_stop` gets 5 s.
- The plugin runs extraction inside the hook. `extractFacts` turns every LLM failure into `[]`,
  so "the call failed" and "nothing to remember" look the same, and the turn counter resets.
- The trajectory poller reads `.trajectory.jsonl` files. The package docs say current OpenClaw keeps
  trajectories in SQLite and no longer reads those files. So `agent_end` is the capture path to fix,
  and the host gives us no file to replay from after a restart.
- Hermes keeps a failed batch and retries it, up to 5 attempts (`agent/pending_drain.py`).

## 1. Extraction queue (#929)

`agent_end`, `before_compaction` and `before_reset` build a job, queue it and return.

- A job holds only what the extractor would read (the last 6 messages for a turn job; the
  12,000-character truncated text for a full job), the mode, and whether a Crystal is due.
- One worker per process, one job at a time. It is a module singleton, so a re-register does not
  start a second one.
- Limits: 20 jobs. When full, drop the oldest and log it.
- Retry: a failed job waits 1, 5, 15, then 15 minutes. After 5 attempts it is dropped and logged.
- A job that failed at the store step keeps its extracted facts and retries only the store.
- `extractFacts` and `extractFactsForCompaction` report failure as an error, not as `[]`.
- The poller does not advance its file offset when extraction fails.

**Gateway only.** A one-shot CLI process can exit as soon as the hook returns. The queue is used only
after `gateway_start` has fired. Without it, extraction stays inside the hook, as today.

**Gateway stop.** `gateway_stop` stops the worker and logs how many jobs are lost. It does not try
to finish them: 5 s is not enough for an LLM call.

**Disk.** Step 1 is memory only. No conversation text is written to disk. Step 2, after the local-file
seal (#945) is released: the queue is saved sealed after each failure and on stop, and loaded on
start. Without the seal there is no file.

## 2. Which model (#929)

Today: override, primary if it is cheap, cheapest model in the user's config, then a hardcoded table.
The QA run got its model from the table, and that model timed out while the chat model answered.

New order:

1. `extraction.llm` override.
2. The primary model, if it is a cheap one.
3. The cheapest cheap model in the user's config.
4. The primary model. The user's chat already proves it works.
5. The table, only when no primary model is known.

If a job fails with a timeout or a server error on a model from step 2, 3 or 5, the next attempt uses
the primary model, and the process stays on it. An override is never replaced.

Cost: a user with no cheap model configured now extracts on their chat model. This costs more than
the table model and it works. The override stays the way to choose a cheaper one. No new setting.

Why `glm-5.3-flash` timed out is not known. This design does not depend on the answer.

## 3. A failed cycle is visible (#929)

- Log for each failure: reason (`timeout`, `http_<code>`, `parse`, `store`), attempt, job age. No text.
- After 3 failed attempts in a row, or any dropped job, add one sentence to the next prompt, at most
  once per day: "TotalReclaw could not save memories from recent messages because the extraction
  model is not answering. Tell the user." A success resets the count.

## 4. Same-fact judge (#930)

**Reasons.** The judge returns a relation, or `null` with a reason: `no_llm`, `max_calls`,
`cycle_budget`, `timeout`, `llm_error`, `bad_answer`. Each `null` logs reason, cosine, fact ids and
elapsed time. A judged store logs the relation. No fact text.

**Budgets.** In the worker the hook budget no longer applies: 30 s per call, 90 s per cycle, 8 calls.
When extraction runs inside the hook, the current 8 s and 20 s stay.

**Rule change (core).** `resolve_judged_write` gets an opt-in input, `recheck_unjudged`. With it, an
unjudged pair is never skipped unless the new text is an exact copy (core's normalized match). The
new fact is stored and the result names the old fact id to judge again. This covers both QA cases:
the dropped update at 0.87, and the two contradicting facts at 0.66. Hermes and MCP are unchanged
until they pass the input. This needs a core release before the plugin can use it.

**Retry.** The plugin keeps `(new id, old id, attempts, created)` in a state file. Ids only, so it is
safe to write and it survives a restart. When the queue is idle, the worker:

1. Fetches both facts by id and decrypts them. A fact not indexed yet waits for the next pass.
2. Drops the pair if either fact is inactive or pinned, or if the pin state cannot be read.
3. Judges it. UPDATE or NEGATION: forget the old fact. SAME or SUBSET: forget the new one (what the
   write path would have skipped). RELATED or UNRELATED: keep both.

Limits: 50 pairs (oldest out first), 5 attempts, 7 days, 2 pairs per idle pass. A pair that runs out
keeps both facts and logs it. Until then recall can return both, which is better than losing the
new one.

## Not in this design

- Quota refusals on the plugin (#550). The queue does not retry them.
- Hermes and MCP behaviour.
- A recovery path for jobs lost on a restart before step 2.

## Test plan

Unit (fake clock, fake LLM):

- The hook returns before the LLM call resolves; one job runs at a time; size and attempt limits.
- A failed call is retried; an empty answer is not.
- Without `gateway_start`, extraction runs inside the hook.
- `gateway_stop` leaves no file that holds message text.
- Model order, and the switch to the primary model after a timeout.
- The notice appears after 3 failures, once per day, and not after a success.
- Each `null` reason; no fact text in any log line.
- Core: with `recheck_unjudged`, an unjudged pair is stored unless exact; without it, output is
  unchanged. Parity fixture for WASM and PyO3.
- Re-judge: each relation, pinned, inactive, not indexed, limits.

Staging E2E (fresh account, real gateway, an OpenAI-compatible stub in front of the model):

- #929: the stub delays extraction calls by 60 s twice, then passes them on. Expect: `agent_end`
  never times out, and the stated facts are recalled in a new session. Then delay always: expect one
  notice.
- #930: the stub delays only judge calls. Say the friend lives in Faro, then that they moved to
  Coimbra. Expect both stored and a logged reason. Let judge calls through: expect Faro forgotten
  and recall to answer Coimbra.

## PR split

1. Plugin: judge reasons and relation in logs; model order. No new behaviour beyond the order.
2. Plugin: the queue, failure reporting and the notice.
3. Core: `recheck_unjudged` with WASM and PyO3 bindings. Then a core release.
4. Plugin: the re-judge pairs.
5. Plugin, after #945 ships: the sealed queue file.
