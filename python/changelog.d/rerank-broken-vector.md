### Fixed

- **One broken stored vector no longer breaks recall or the checks before a write.** A vector with a number that is not finite is passed to core as no vector, in the ranking, the duplicate check, the write gate, the same-fact judge and the check against pinned memories. That memory is compared by its words.
