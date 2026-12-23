### Fixed

- **A failed extraction no longer looks like "nothing to remember" (#929).** A timeout, an HTTP error or an unreadable answer (also JSON without a list of facts) from the extraction model is logged with its reason, and so is a failed store. A failed part of an import still gives no facts, with one warning in the log. The same messages are tried again 1, 2, 4 and 8 cycles later. After 5 failures in a row the plugin gives up on that part, logs one line with counts and the reason, and goes on.

- **Extraction reads the conversation in parts, oldest first (#929).** `agent_end` reads everything since its last successful run, not only the last 6 messages, up to 12,000 characters at a time; the rest is read in the next cycle. Assistant replies are shortened to 2,000 characters. Your own text is not, except one message above 12,000 characters, which is read in part and logged. The trajectory poller moves its position only after an extraction, so turns that wait are not skipped. It reads at most 5 parts per poll. When the poller has no saved position at all, the session files that exist then are read from their end; otherwise a file it has no position for is read from its start. This is kept in memory for up to 200 sessions: after a restart of the gateway the last 6 messages are read, and what was not read can then be lost. Before a compaction, up to 5 parts of what is unread are read first. Before a reset, 5 parts are read at once and up to 15 more in the background; if more is left, the log says how many messages. A part that fails in a compaction or reset is not tried again there. A part whose reply is cut off twice is given up, with one log line.

- **A used-up monthly allowance stops the model calls (#929).** After the relay refuses a write with `quota_exceeded`, the plugin does not extract for an hour (on the Free plan, as long as the allowance shows as used up).

- **A slow or failing cheap model is replaced by your primary model for up to 30 minutes (#929).** When the plugin picked the extraction model itself and that model times out or returns a server error, your primary model is used for up to 30 minutes. A model that you set yourself is never replaced. Only automatic extraction changes models; imports and other calls keep theirs.

- **One extraction at a time per session (#929).** An `agent_end` that arrives while the last one is still extracting waits; one more run follows when that one ends well. A compaction or a reset waits for the running one before it reads.

- **The log says why the same-fact judge did not answer (#930)**, and which relation it gave for each pair it did. Ids and numbers only, never memory text.

- **A cut-off reply is recognised for every model (#929).** `finish_reason: "length"` or `stop_reason: "max_tokens"`, and, when the provider sends no reason, a reply that starts like JSON and does not end. It is asked once more with twice the limit, tried at most two times, then given up with one log line.

- **The switch to your primary model (#929).** Any failure of the primary model ends the switch: a timeout, an error, a refusal, a cut-off or empty answer goes back to the cheap model at once. After a rate limit (429) the call ends, and the next one starts with the cheap model.

- **Without a model for extraction nothing is read (#929).** No session counts as read and the trajectory poller does not touch its state file.
