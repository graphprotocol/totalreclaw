### Fixed

- **An import reads all of each conversation.** The import says which parts it could not read, and reads them at the next run (`--resume`). Without a model it says so and does not start.
- An import only adds memories. It no longer removes or replaces one that is stored.
- A preview of an import no longer makes the next turn go unread.
