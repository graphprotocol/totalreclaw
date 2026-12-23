### Fixed

- **The plugin no longer reads the whole conversation again after every turn on OpenClaw 2026.6.11 (#929).** The host adds its metadata blocks to the newest user message and drops them from the history a turn later, so the read mark never matched. The blocks are no longer sent to the extraction model either.
- **A history that no longer matches the read mark is not read from its start**: only its newest part is read, and one line is logged.
