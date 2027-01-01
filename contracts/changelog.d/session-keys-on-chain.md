### Changed

- `TotalReclawAccount` (not deployed): the owner adds a session key on the chain with `addSessionKey(key, target, validUntil)`. The EntryPoint refuses the key after its end date, an account lists at most 8 keys that anyone can read, and `revokeSessionKey` is permanent. A key's operation is only accepted when a paymaster pays its fee. The signed permission sent with the first write is removed.
