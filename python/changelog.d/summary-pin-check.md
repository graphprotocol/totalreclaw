### Fixed

- **A session summary no longer goes against a pinned memory.** Extracted facts were checked against pinned memories, but the summary written at the end of a session was not, so "maybe we move analytics back" could be saved as a decision and recalled as one. The parts that contradict a pinned memory are now dropped. If that leaves nothing, no summary is stored for the session. If the check gets no answer, the summary waits and is checked again later; it is never stored unchecked.
