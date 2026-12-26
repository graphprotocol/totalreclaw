### Fixed

- A read that failed is no longer an empty answer. When the TotalReclaw service cannot be reached, answers with an error or sends no data, `totalreclaw_recall` says that it cannot reach the memory service, and it returns no list. Before, it could return no memories.
- A memory that is saved while the duplicate check could not read the vault is stored, and the answer says that it was not checked (`duplicate_check: not_done`).
- Pin, unpin, retype and set scope say that the memory could not be read, not that it does not exist.
- With no account, the server tells the agent to ask if the user is new or already has a recovery phrase before it starts pairing.
- The pairing steps say that the page asks the user to tick a box, not to retype words.
- A save that fails because the service cannot be reached says so in plain words.
- `totalreclaw_remember` accepts `text` for a single fact, the same as `fact`.
- The description of `force` says to use it only to send again a fact that was just refused as a possible duplicate.
- `totalreclaw_pair` without a `mode` opens nothing and tells the agent to ask first. It no longer picks `generate`.
- The requests for registration, status and account have a time limit.
- An account with derived keys no longer stops the server when the service cannot be reached at start. A later tool call tries again.
- When the registration of an account did not succeed, the next save registers it again before it looks up the account.
- The server answers the host before it has looked up the account, so a slow network no longer delays its start.
