### Fixed

- **Turns that were not read yet are no longer lost when a compaction cuts them off the history (#1104).** The plugin keeps them in memory, up to 240,000 characters per session, and the next compaction or reset reads them first. A restart of the gateway still drops them.
