### Fixed

- **One capture of each turn when the plugin and the MCP server both run (#929, #1035).** While the `agent_end` hook captures, the session file readers stand aside. While the hook cannot store, it keeps its turns. A session of a scheduled job is read only from the time jobs were allowed.
- A cut session file is followed by a hash of the last line that was read, when that line has no number.
- A damaged state file is kept as a copy (`.damaged`).
- A full disk no longer leaves an empty lock file behind.
- Limits: where only the plugin cannot store and the MCP server also reads, a turn can be stored twice; a chat that ends while the allowance is used up can lose the turns of that time.
