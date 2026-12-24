### Fixed

- **Pinned memories without a search vector are chosen better.** The word "user" no longer counts as a shared word, so the pins that are really about the same thing are asked about.
- **A conversation is protected only when a save really waits for it.** A save that was stored at once no longer keeps a refused conversation in the queue for good.
- **The update notice no longer replaces a waiting notice.**
- **A save you asked for is kept when the model's reply is cut off.** Such a conversation stays queued instead of being dropped after two cut-off replies.
