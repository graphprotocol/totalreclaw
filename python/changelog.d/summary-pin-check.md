### Fixed

- **A session summary no longer goes against a pinned memory.** Extracted facts were checked against pinned memories, but the summary written at the end of a session was not, so "maybe we move analytics back" could be saved as a decision and recalled as one. The parts that contradict a pinned memory are now dropped, and you are told. A summary that could not be checked is not stored yet: it waits and is checked again, and after 5 tries it is dropped and you are told. A pinned memory that the vault search does not return is not checked.
