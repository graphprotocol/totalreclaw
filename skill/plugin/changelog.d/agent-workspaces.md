### Fixed

- With your own workspace folder (`agents.defaults.workspace`, or one per agent), the plugin wrote its `MEMORY.md` header only to `~/.openclaw/workspace`, so the agent did not see it and could write your facts to its own files. It now goes to the workspace of each agent, as OpenClaw resolves it, A new `MEMORY.md` is made only after OpenClaw's first set-up of that workspace is over. A named pipe or a file over 2 MB is left alone.
- The plugin no longer puts a copy of its skill into a workspace: OpenClaw gets it from the plugin itself. A copy that an earlier release made is still renewed.
- The plugin no longer writes through a link that leads out of a workspace, also when `MEMORY.md` or the `skills` folder is such a link. If an old skill copy is behind such a link, the log and `openclaw totalreclaw status` say so.
- While OpenClaw sets up a new workspace, the header is not there yet; the plugin now also says in each turn to use `memory_save`, not `MEMORY.md`.
