### Added

- **`fact_owner(payload)`**: reads the owner of an encoded fact record, or nothing when it cannot be read. Bindings: WASM `factOwner`, PyO3 `fact_owner`. Vectors: `tests/parity/fixtures/fact-owner-v1.json`. No client uses it yet.
