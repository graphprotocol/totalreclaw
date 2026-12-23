### Fixed

- **In the managed service, a confirmation for sensitive data now works together with the one for a pinned memory.** Replacing a pinned memory with such a text asked again and again.
- **In the managed service, text with half a character (for example an emoji cut at a length limit) is stored in a clean form** instead of being refused.
- **The "similar memory" answer gives the stored text only in `existing_text`,** not inside the instruction.

### Removed

- Three unused functions for direct writes to a local test chain.
