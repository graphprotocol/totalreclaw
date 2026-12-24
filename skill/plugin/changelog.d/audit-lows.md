### Fixed

- After `pair --replace` the command says to restart the gateway: until then it uses the previous account.
- The plan and usage of another account are no longer shown after a new pairing.
- While an import runs, the end of a turn still records what a group said, and a turn in another chat no longer ends the import's pause on extraction.
- The list of sessions without memory is changed under a lock, so the plugin and the MCP server no longer overwrite each other's entries.
