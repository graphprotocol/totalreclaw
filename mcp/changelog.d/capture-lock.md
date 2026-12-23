### Changed

- **The automatic capture reads only chats that begin while it is running.** At a start (also after a time without a model or without pairing), a session file that has no mark yet starts at its end. A chat with a mark goes on at it.

### Fixed

- **Only one program at a time reads the session files (part of #1035).** Several MCP servers on one machine read the same OpenClaw chats and wrote the same `~/.totalreclaw/extract-state.json`, so a chat could be saved twice, and one server could give up the waiting facts of another. One server now holds a lock; another takes over when it is gone. The OpenClaw plugin does not use the lock yet.
- **A damaged `extract-state.json` no longer stops the automatic capture or makes it read old chats again.** The file is checked, written in one step and private (0600).
- **A long OpenClaw chat is no longer skipped.** Older OpenClaw versions cut a full session file at its front; the reader now finds its place by the number of the last event it read.
- `totalreclaw_status` says when a host has no OpenClaw session files, so the automatic capture has nothing to read there (OpenClaw 2026.9.2 and later).
