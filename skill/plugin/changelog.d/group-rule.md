### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** In a group that is not allowed, in a scheduled job or a heartbeat (unless the owner allows them), and in a turn whose chat cannot be told, the memory tools answer with a short note, and nothing is recalled or saved. This also applies to existing installations.
- Text said while memory was off is not read later, also not after a group is allowed.
- At the first start after the update, automatic memory begins with new messages.
- `tr` memory commands (`remember`, `recall`, `forget`, `export`, `pin`, `unpin`, `retype`, `set_scope`) do not run from an agent's shell. Run them in your own terminal.
- Context blocks of newer OpenClaw versions are taken out of the text before it is read.

### Added

- **`/totalreclaw-groups`** (owner only, in a direct chat or the web chat) and **`openclaw totalreclaw groups`** (in your own terminal) list the groups the agent has seen and allow, block or remove them, and switch memory for scheduled jobs. The owner is named in `commands.ownerAllowFrom` for the channel used. The agent tells the owner about the rule in the owner's direct chat. See the setup guide, "Group chats".
