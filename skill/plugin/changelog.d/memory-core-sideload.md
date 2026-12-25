### Fixed

- On OpenClaw 2026.8.1 to 2026.11.9, `memory_search` and `memory_get` searched OpenClaw's files and not your memories. The plugin now turns OpenClaw's `memory-core` off (`plugins.entries.memory-core.enabled=false`) when it holds the memory slot and you have no `memory-core` entry of your own. OpenClaw's dreaming and its `intent` tool are off with it. `openclaw totalreclaw status` says what was set and how to undo it.
