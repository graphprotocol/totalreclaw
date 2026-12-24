### Fixed

- **A pairing during the start of Hermes is no longer undone** ([#1065](https://github.com/graphprotocol/totalreclaw/issues/1065)). The local migration and the start replace the credentials file only when it still holds what they read, also when another program (such as the MCP server) wrote it. Hermes then uses the new account.
- **A migration that is stopped half way loses nothing.** The next start puts the file back. An existing `credentials.json.bak` is kept under a new name.
- **A start changes the credentials file only when there is something to change** (moving the phrase into the OS keychain), and keeps the other fields. A file that other users can read goes back to 0600. `TOTALRECLAW_RECOVERY_PHRASE` no longer writes over a file that holds another account.
- **Pairing waits up to 10 seconds** while something else writes the file, and reports success only when the credentials read back from disk.
- **Setup writes the credentials file in one step**, readable by the owner only from the start. It says so when the credentials path is a link that it replaces.
