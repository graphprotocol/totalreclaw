### Fixed

- With your own workspace folder (`agents.defaults.workspace`, or one per agent), the plugin wrote its `MEMORY.md` header and its skill copy only to `~/.openclaw/workspace`, so the agent did not see them and could write your facts to its own files. Both now go to the workspace of each agent, as OpenClaw resolves it. A workspace that does not exist yet gets them at a later start.
- The plugin no longer writes through a link that leads out of a workspace, also when `MEMORY.md` or the `skills` folder is such a link.
