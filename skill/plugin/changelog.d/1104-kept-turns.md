### Fixed

- **Turns that were not read yet are no longer lost when a compaction cuts them off the history (#1104).** The plugin keeps them in memory, up to about 240,000 characters per session (the newest turn always stays), and the next compaction or reset reads them first. A turn is not stored twice, also when a reset is still reading in the background. They follow the group rule when they are read. A restart of the gateway still drops them.
