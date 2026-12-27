### Fixed

- A memory service that takes requests and never answers at the start of the gateway no longer holds the first turns and the memory tools for minutes. The first turn says that memory cannot be reached, and a registration that got no answer is sent again with a later use. While it has no answer, a memory tool that writes says at once that nothing was saved.
