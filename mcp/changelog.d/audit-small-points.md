### Fixed

- **In the managed service, a confirmation for sensitive data now works together with the one for a pinned memory.** Replacing a pinned memory with such a text asked again and again.
- **In the managed service, one confirmation for sensitive data stores a value once.** A second copy of it in other letter case or spacing, a second call at the same time, or a retry after a write with no clear answer, asks again. An exact repeat in one call is one fact.
- **In the managed service, a confirmation for sensitive data no longer counts after the account changes.**
- **In the managed service, a debrief write with no clear answer says `unconfirmed`,** as remember does, not that it failed.
- **In the managed service, a session summary is checked before its texts are cut to their length limit.**
- **In the managed service, text with half a character (for example an emoji cut at a length limit) is stored in a clean form** instead of being refused.
- **The "similar memory" answer gives the stored text only in `existing_text`,** not inside the instruction.

### Removed

- Three unused functions for direct writes to a local test chain.
