### Fixed

- **`totalreclaw_remember` with `force=true` asks when the new memory is close to a pinned one, also when an unpinned memory is closer.** Before, only the closest memory was looked at.
- **A change of type or scope that was sent but is not confirmed is no longer reported as failed.** The answer says that it may be stored, as for a pin.
- **A batch that meets the monthly limit also names the memories that were sent before it and are not confirmed yet** (`RelayWriteQuotaExceeded.maybe_ops`).
- **Pin, unpin, a change of type or scope, and a search of old memories run the embedding model outside the event loop.**

### Changed

- `userop.drop_account(account, give_up=True)` also drops an account with an open write or an unsaved forget, for an account whose keys are deleted.
