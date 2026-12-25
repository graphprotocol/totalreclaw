### Fixed

- An answer that asks you first now says that the memory was not stored, changed or removed yet. Replacing a pinned memory also returns `stored: false`.
- When the server suggests `replaces`, the agent is told to tell you what it replaced.
- `totalreclaw_remember` stores the same `source` (`user`) with `fact` and with `facts`.
- On the managed service, `totalreclaw_recall` names the types `claim`, `preference`, `directive`, `commitment`, `episode` and `summary`, also for older memories.
