### Fixed

- When the chain RPC cannot be reached at start, the plugin saves and searches nothing until it has the Smart Account address, and says so. It tries again every 30 seconds. `memory_search` answers "unavailable", not an empty list, and unread turns are read later. Before, a save could go out under the wrong owner and was then not found again.
- The address is kept in `credentials.json` with the key address of its phrase. A later start still asks the chain, and uses the saved address when the chain cannot be asked.
