### Fixed

- The account address is computed on your computer from your key. It is no longer looked up on the network, or read from the credentials file.
- Before each save or forget, the plugin checks that the record names the account of your recovery phrase. If the phrase changed while the gateway was running, nothing is sent: restart the gateway.

### Changed

- Uses core 2.9.0-rc.5.
