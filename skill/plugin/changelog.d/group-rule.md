### Changed

- **Memory works in direct chats. Groups need to be allowed by the owner.** In a group that is not allowed, in a scheduled job or a heartbeat (unless the owner allows them), and in a turn whose chat cannot be told, the memory tools answer with a short note, and nothing is recalled or saved.
- Text said while memory was off is not read later, also not after a group is allowed.
- `tr` memory commands (`remember`, `recall`, `forget`, `export`, `pin`, `unpin`, `retype`, `set_scope`) do not run from an agent's shell. Run them in your own terminal.
- Context blocks of newer OpenClaw versions are taken out of the text before it is read.
