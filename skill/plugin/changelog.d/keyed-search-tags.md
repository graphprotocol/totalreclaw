### Changed

- **Search tags are keyed (internal#573).** Words, similarity buckets, names and the digest marker are tagged with a key derived from the recovery phrase, and the duplicate check uses a keyed fingerprint. The relay and the index no longer see hashes that can be computed from the words alone. Words such as "the" or "what" get no tag; a search of such words only shows the newest memories.
- **Pin, unpin, retype and set scope work on memories stored with keyed tags only.** For any other memory they say that nothing was changed.
- Needs `@totalreclaw/core` 3.0.0.
