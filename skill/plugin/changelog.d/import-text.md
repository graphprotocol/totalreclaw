### Fixed

- **An import reads long conversations in parts.** Long replies of the assistant are shortened, and the preview and the status say so. The import says which parts it could not read, and reads them at the next run (`--resume`), without sending a stored part again.
- `import abort` on a failed import ends it. A finished import is not read again.
- Without a model it says so and does not start.
- An import only adds memories. It no longer removes or replaces one that is stored.
- A preview of an import no longer makes the next turn go unread.
