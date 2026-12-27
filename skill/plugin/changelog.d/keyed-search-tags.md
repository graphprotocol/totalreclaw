### Changed

- **Search tags are keyed (internal#573).** Words, similarity buckets, names and the digest marker are tagged with a key derived from the recovery phrase, and the duplicate check uses a keyed fingerprint. The relay and the index no longer see hashes that can be computed from the words alone. Words such as "the" or "what" get no tag; a search of such words only shows the newest memories.
- **Pin, unpin, retype and set scope work on memories stored with keyed tags only.** For any other memory they say that nothing was changed.
- Memories saved by earlier versions have the old tags: a search by words, the duplicate check and the contradiction check do not match them.
- Needs `@totalreclaw/core` 3.0.0 (this build pins 3.0.0-rc.1).
- A write that the relay cannot take (too large, unreadable) is tried once; an explicit save says why it was not stored. One memory holds about 1,400 different words.
- While the plugin is too old, no turn is given up, and no scheduled turn gets the notice.
