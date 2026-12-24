### Fixed

- **A pinned memory without a search vector is checked too (#1127).** A session summary was asked about such a pin only when it shared a word with it, so a reversal in other words was stored. The vector is now made on the spot while there is time; the pins left without one are asked about when they share a word, as before. Without an embedding model, those that share the largest part of their words come first.
