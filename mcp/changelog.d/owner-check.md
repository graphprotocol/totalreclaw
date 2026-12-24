### Fixed

- Before each save, the server checks that the record names the account that sends it.
- The account address is computed on your computer from your key. It is no longer looked up on the network at start, or taken from the credentials file; `totalreclaw_status` says when the file names another address.
- `totalreclaw_status` and `totalreclaw_upgrade` use the address of your account, not one passed to the tool.

### Changed

- Uses core 2.9.0-rc.5.
