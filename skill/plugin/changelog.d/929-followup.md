### Fixed

- **A compaction or reset now holds the session while it reads (#929).** An `agent_end` that arrives meanwhile runs after it, so nothing is read twice.

- **OpenAI reasoning models (`o*`, `gpt-5*`) get the same output floor of 16,000 tokens as Claude (#929)**, because their thinking counts toward the limit. The extraction prompt now says how many facts at most are stored.

- **A used-up allowance stays used up for the month (#929)**, also when the last billing answer is old, and it is recognised however the relay words it.

- **A host that names no session gets no read marks (#929)**, so two sessions never share one; `sessionId` is used when there is no `sessionKey`.
