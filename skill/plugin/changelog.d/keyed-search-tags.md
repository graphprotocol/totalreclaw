### Changed

- **Search tags are keyed (internal#573).** Words, similarity buckets, names and the digest marker are tagged with a key derived from the recovery phrase, and the duplicate check uses a keyed fingerprint. The relay and the index no longer see hashes that can be computed from the words alone. Words such as "the" or "what" get no tag; a search of such words only shows the newest memories.
- **Pin, unpin, retype and set scope work on memories stored with keyed tags only.** For any other memory they say that nothing was changed.
- Memories saved before the service moves are not visible after it, also not in an export. Export them before the move and import the file afterwards (docs/guides/update-to-launch-release.md).
- Needs `@totalreclaw/core` 3.0.0 (this build pins 3.0.0-rc.4).
- A write that the relay cannot take (too large, unreadable) is tried once; an explicit save says why it was not stored. One memory holds about 1,400 different words.
- While the plugin is too old, no turn is given up, and no scheduled turn gets the notice.
- When the relay refuses only writes, reads keep working and no model is asked for an hour. A session summary that cannot be saved is named in the log; it is not saved later.
- An import asks the write path before anything goes to a model, and stops at the first refusal. A memory the relay cannot take is left out of an import, and split off from the rest of its batch when the batch removes nothing.
- Pin, unpin, retype and set scope change nothing when the search tags cannot be built, and no write goes out without its similarity tags because a core function failed. A missing embedding model still leaves word and entity tags.
- A memory that was pinned, unpinned, retyped or moved to a scope carries its duplicate fingerprint again, so a later save or import of the same sentence does not store it twice.
