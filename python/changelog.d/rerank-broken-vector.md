### Fixed

- **One broken stored vector no longer fails a recall.** A vector with a number that is not finite is passed to the ranking as no vector, so that memory is ranked by its words.
