### Added

- Session keys of the account (feature `managed`). WASM: `encodeAddSessionKey`, `encodeUpgradeAndAddSessionKey`, `encodeRevokeSessionKey`, `encodeCreateAccount`, `encodeGetSessionKeys`, `decodeSessionKeys`. PyO3: `encode_get_session_key`, `decode_session_key`, `encode_session_nonce_call`, `sign_session_userop`.
- `vault-keys-v1`, the vault keys without a signing key: `validateVaultKeysV1` (WASM), `session_key_bundle` (PyO3).

### Changed

- A `derived-bundle-v1` with `signing.kind` `session-key` has no `grant` member any more: the permission is on the chain.
