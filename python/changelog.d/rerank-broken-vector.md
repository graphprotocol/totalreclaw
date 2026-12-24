### Fixed

- **One broken stored vector no longer stops forget, recall or new memories.** A vector with a number that is not finite is now read as no vector, so that memory is compared by its words. The same holds when the model gives such a vector for a new memory or a query.
