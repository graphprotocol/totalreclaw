### Fixed

- After `pair --replace` the command says to restart the gateway: until then it uses the previous account. The JSON outputs carry `restart_required: true`.
- The plan and usage of another account are no longer shown after a new pairing.
- While an import runs, the end of a turn still records what a group said, and a turn in another chat, or a second import that ends first, no longer ends the pause on extraction.
- The list of sessions without memory is changed under a lock, so the plugin and the MCP server no longer overwrite each other's entries.
