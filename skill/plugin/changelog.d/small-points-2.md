### Fixed

- `/totalreclaw-restart`: when a list of allowed senders is configured (`commands.ownerAllowFrom`, `commands.allowFrom` or the channel's `allowFrom`), only those senders can restart.
- Replacing a pinned memory with `memory_save` needs a new message from the user before the confirmation counts, as forgetting one already does.
- The check of the credentials file's mode refuses any access for the group or others, also with modes such as 0444.
- `tr export` stops with an error when a page of the vault cannot be read, instead of ending with a shorter export.
- Errors of the relay API name the status and the error code, not the response text.
