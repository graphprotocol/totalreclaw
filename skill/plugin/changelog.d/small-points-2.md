### Fixed

- `/totalreclaw-restart`: when a list of allowed senders is configured (`commands.ownerAllowFrom`, `commands.allowFrom`, or the `allowFrom` of a channel or of one of its accounts), only listed senders can restart. With one of the `commands` lists set, a `*` in a channel's list does not count. Without any list, nothing changes.
- Replacing a pinned memory with `memory_save` needs a new message from the user before the confirmation counts, as forgetting one already does.
- The check of the credentials file's mode refuses any access for the group or others, also with modes such as 0444. A mounted secret needs mode 0400, owned by the gateway's user.
- `tr export` stops with an error when a page of the vault cannot be read, instead of ending with a shorter export.
- `tr export` says how many memories it could not decrypt, and is an error when it can decrypt none of them.
- Errors of the relay API name the status and the error code, not the response text.
