### Added

- Session keys of the account (feature `managed`). WASM: `encodeAddSessionKey`, `encodeUpgradeAndAddSessionKey`, `encodeRevokeSessionKey`, `encodeCreateAccount`, `encodeGetSessionKeys`, `decodeSessionKeys`, `encodeGetSessionKey`, `sessionKeyIsValid`. PyO3: `encode_get_session_key`, `decode_session_key`, `encode_session_nonce_call`, `sign_session_userop`, `session_key_is_valid`. The signature function accepts only saves to the data contract the caller gives it.
- `vault-keys-v1`, the vault keys without a signing key: `validateVaultKeysV1` (WASM), `session_key_bundle` (PyO3).

### Changed

- A `derived-bundle-v1` with `signing.kind` `session-key` has no `grant` member any more: the permission is on the chain.
