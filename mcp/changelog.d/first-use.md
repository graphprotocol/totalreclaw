### Fixed

- A read that failed is no longer an empty answer. When the TotalReclaw service cannot be reached, answers with an error or sends no data, `totalreclaw_recall` says that the memory could not be read, and it returns no list. Before, it could return no memories.
- A memory that is saved while the duplicate check could not read the vault is stored, and the answer says that it was not checked (`duplicate_check: not_done`).
- Pin, unpin, retype and set scope say that the memory could not be read, not that it does not exist.
- With no account, the server tells the agent to ask if the user is new or already has a recovery phrase before it starts pairing.
- The pairing steps say that the page asks the user to tick a box, not to retype words.
- A save that fails because the service cannot be reached says so in plain words.
- `totalreclaw_remember` accepts `text` for a single fact, the same as `fact`.
- The server answers the host before it has looked up the account, so a slow network no longer delays its start.
