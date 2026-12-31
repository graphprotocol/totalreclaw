# OpenClaw plugin: extraction that does not lose memories (#929, #930)

Status: accepted design. Scope: the OpenClaw plugin. No core change.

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

- A job holds only what the extractor would read, the mode, and whether a Crystal is due.
  For a turn job that is every message since the last one that was extracted or queued, not the
  last 6. For both modes it is cut to 12,000 characters.
- One worker per process, one job at a time. It is a module singleton, so a re-register does not
  start a second one.
- Limits: 20 jobs. When full, drop the oldest and log it.
- Retry: a failed job waits 1, 5, 15, then 15 minutes. After 5 attempts, or 24 hours after it was
  made, it is dropped and logged.
- No credit (HTTP 402) counts as an outage: the job keeps its messages, with the same limits.
- While it waits, a job does not block the jobs behind it.
- A job that failed at the store step keeps its extracted facts and retries only the store.
- `extractFacts` and `extractFactsForCompaction` report failure as an error, not as `[]`.
- The poller does not advance its file offset when extraction fails.

**Gateway only.** A one-shot CLI process can exit as soon as the hook returns. The queue is used only
after `gateway_start` has fired. Without it, extraction stays inside the hook, as today.

**Overlap.** One worker means one extraction at a time. Without the queue (one-shot process), only
one extraction per session runs inside the hook. A second `agent_end` for that session does nothing
and does not reset the turn counter.

**Nothing is skipped.** After a skipped or failed extraction, the next run reads all messages since
the last successful one, cut to 12,000 characters. Reading only the last 6 messages would lose the
skipped turns. This holds from PR 1 on.

**Gateway stop.** `gateway_stop` stops the worker. It makes no LLM call: 5 s is not enough. It first
stores the facts that wait for a judge or for a store retry, if the 5 s allow it. Then it drops the
rest and logs the count.

**Forgotten while waiting.** A job can hold a fact for 24 hours, and the user can forget it in that
time. Every store from the queue goes through `storeExtractedFacts`, where the forget guard sits
(forget design, #949 section 5). PR 2 is not released before that guard.

**Disk.** PR 2 is memory only. No conversation text is written to disk. PR 3, after the local-file
seal is released: the queue is saved sealed after each failure and on stop, and loaded on
start. Without the seal there is no file.

## 2. Which model (#929)

The order stays as it is: override, the primary model if it is cheap, the cheapest cheap model in
the user's config, then the table.

Only a switch is new. When a model from the last three steps times out or returns a server error
(5xx), the plugin changes to the primary model and stays on it for the rest of the process. A job
does not spend five attempts on such a model: one attempt, then the switch, then the same job tries
the primary model at once. The single retry after a timeout (#966) does not apply to such a model,
so the two do not add up. An override is never replaced. Other errors (401, 402, 429) do not
switch. A user whose cheap model works pays what they pay today.

Why `glm-5.3-flash` timed out is not known. This design does not depend on the answer.

## 3. A failed cycle is visible (#929)

- Log for each failure: reason (`timeout`, `http_<code>`, `parse`, `store`), attempt, job age. No text.
- After 3 failed attempts in a row, or any dropped job, add one sentence to the next prompt, at most
  once per day: "TotalReclaw could not save memories from recent messages because the extraction
  model is not answering. Tell the user." A success resets the count.
- HTTP 402 has its own sentence, told once until a call succeeds again: "TotalReclaw cannot save
  memories: the account of the extraction model has no credit. Tell the user."

## 4. Same-fact judge (#930)

**Reasons.** The judge returns a relation, or `null` with a reason: `no_llm`, `max_calls`,
`cycle_budget`, `timeout`, `llm_error`, `bad_answer`. Each `null` logs reason, cosine, fact ids and
elapsed time. A judged store logs the relation. No fact text.

**Budgets.** In the worker the hook budget no longer applies: 30 s per call, 90 s per cycle, 8 calls.
When extraction runs inside the hook, the current 8 s and 20 s stay, and the rules decide as today.

**Retry through the queue.** In the worker, a fact whose judge has no answer is not written and not
skipped. The job is not finished: it keeps the extracted fact and judges it again after the job's
waiting times, against candidates read again at that time. Exact copies are caught before the
judge (core `planJudgedWrite`), so they never wait. After the last attempt the plugin stores the new
fact, keeps both, and logs the ids. Core is not changed: the plugin sees the missing answer in the
verdicts and does not apply the rules result.

**Order.** A fact that waited must not replace a newer one. This holds for every attempt after the
first, also when the extraction itself failed first. UPDATE and NEGATION (from the judge or from the
extractor) replace a stored fact only if the block `timestamp` of its row is older than the job.
`createdAt` is no use here: a pin or retype keeps it. Otherwise both are kept.

## Not in this design

- Quota refusals on the plugin (#550). The queue does not retry them.
- Hermes and MCP behaviour.
- A recovery path for jobs lost on a restart before the sealed queue file (PR 3).

## Test plan

Unit (fake clock, fake LLM):

- The hook returns before the LLM call resolves; one job runs at a time; size and attempt limits.
- A failed call is retried; an empty answer is not.
- Without `gateway_start`, extraction runs inside the hook.
- `gateway_stop` stores waiting facts when it can, and leaves no file that holds message text.
- The model order is unchanged. The switch happens after one timeout or 5xx, not on 402 or 429, and
  never for an override.
- The notice appears after 3 failures, once per day, and not after a success. The 402 sentence
  appears once.
- One extraction per session without the queue.
- After a skipped or failed extraction, the next one reads all messages since the last success.
- A fact that is forgotten while its job waits is not stored.
- A row rewritten after the job was made is not replaced.
- Each `null` reason; no fact text in any log line.
- A job with an unjudged fact retries the judge; an exact copy does not wait; after the last attempt
  both facts are kept. A retried UPDATE does not replace a fact created after the job.

Staging E2E (fresh account, real gateway, an OpenAI-compatible stub in front of the model):

- #929: the stub delays extraction calls by 60 s twice, then passes them on. Expect: `agent_end`
  never times out, and the stated facts are recalled in a new session. Then delay always: expect one
  notice.
- #930: the stub delays only judge calls. Say the friend lives in Faro, then that they moved to
  Coimbra. Expect both stored and a logged reason. Let judge calls through: expect Faro forgotten
  and recall to answer Coimbra.

## PR split

1. Plugin: judge reasons and relation in logs, a failed extraction as an error (not `[]`), one
   extraction per session, the model switch.
2. Plugin: the queue, the judge retry and the notices.
3. Plugin: the sealed queue file. It belongs to the launch, because without it a restart loses
   memories. It comes after the core release with the local-file seal (#958).

## QA

- Does the trajectory poller still read anything on current OpenClaw? If not, a later PR removes it.
