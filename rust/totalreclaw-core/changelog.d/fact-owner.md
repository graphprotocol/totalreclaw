### Added

- **`fact_owner(payload)`**: reads the owner of an encoded fact record, or nothing when the record cannot be read, the owner is there twice or it is not UTF-8. This is stricter than the readers in the clients, which take the first one. Bindings: WASM `factOwner`, PyO3 `fact_owner`. Vectors: `tests/parity/fixtures/fact-owner-v1.json`. No client uses it yet.
