### Fixed

- When the account address cannot be computed at start, the plugin saves and searches nothing, and says so. `memory_search` answers "unavailable", not an empty list, and unread turns are read later. Before, a save could go out under the wrong owner and was then not found again.
- The address is kept in `credentials.json` with the key address of its phrase. It is not read back as the account.
