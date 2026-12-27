### Added

- `openclaw totalreclaw export` saves all your memories to a file that only your user can read (`--format json` or `markdown`). The file is readable text, not encrypted, and the plugin does not delete it. Ask the agent to export your memories and it tells you this command.

### Fixed

- The export left out memories saved before April without saying so, and kept only the text and date of newer ones. It now holds every memory with type, importance, source, scope, pin and the other fields, leaves forgotten ones out, and says when a memory could not be read. **If you exported with an earlier version, export again.**
