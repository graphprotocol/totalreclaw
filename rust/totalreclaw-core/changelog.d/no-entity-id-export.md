### Removed

- `deterministicEntityId` / `deterministic_entity_id` in the WASM and PyO3 packages, and `claims::deterministic_entity_id` for Rust callers: an unkeyed hash of an entity name.

### Changed

- `entity_id` in a contradiction result is always empty. It held that hash, and a client wrote it to its log.
