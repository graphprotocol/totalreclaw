### Added

- `SealingKeyring` (Python only): seals values under keys derived from one 32-byte root, and calculates authentication codes for database rows and tokens. The root stays in Rust and is wiped on `close()`. Used by the remote MCP service.
