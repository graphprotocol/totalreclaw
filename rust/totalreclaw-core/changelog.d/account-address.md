### Added

- **`smart_account_address(owner)`**: the account address is computed on your computer, without a network call (`SimpleAccountFactory` v0.7, salt 0). A mixed-case owner must carry its EIP-55 checksum. Bindings: WASM `smartAccountAddress`, PyO3 `smart_account_address`. Vectors: `tests/parity/fixtures/account-address-v1.json`. No client uses it yet.
