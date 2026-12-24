### Fixed

- **A pinned memory without a search vector is checked too (#1127).** A session summary was asked about such a pin only when it shared a word with it, so a reversal in other words was stored. The vector is now made on the spot, and without an embedding model the pins that share the largest part of their words are asked about.
