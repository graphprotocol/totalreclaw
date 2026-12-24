### Fixed

- **The MCP server no longer captures turns that the OpenClaw plugin already captures (#929, #1035).** While the plugin's `agent_end` hook captures, the server's session file reader stands aside. `totalreclaw_status` also says how many captured memories wait to be written, and until when.
- A cut session file is followed by a hash of the last line that was read, when that line has no number.
- A damaged state file is kept as a copy (`.damaged`).
- A full disk no longer leaves an empty lock file behind.
- While the plugin's allowance is used up, the server reads nothing either, and `totalreclaw_status` says so. Limit: a turn can still be stored twice while only the plugin cannot store.
