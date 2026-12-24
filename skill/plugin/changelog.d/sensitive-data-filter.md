### Added

- **The plugin checks for sensitive data before it stores a memory.** Automatic memory and imports leave out passwords, keys, card numbers and similar values. `memory_save` asks you first and stores only after your yes. The terminal remember command refuses them. A direct import says how many it left out, and the digest is built without such memories.
