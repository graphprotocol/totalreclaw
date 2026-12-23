### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** In a group that is not allowed, in a scheduled job or a heartbeat (unless the owner allows them), and in a turn whose chat cannot be told, the memory tools answer with a short note, and nothing is recalled or saved. This also applies to existing installations.

### Added

- **`/totalreclaw-groups`** (owner only, in a direct chat or the web chat) and **`openclaw totalreclaw groups`** (in your own terminal) list the groups the agent has seen and allow, block or remove them, and switch memory for scheduled jobs. The agent tells the owner about the rule once. See the setup guide, "Group chats".
