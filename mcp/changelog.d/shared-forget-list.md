### Changed

- The list of forgotten memories is now saved, encrypted, in the file that Hermes and the OpenClaw plugin use (`forget-ledger-<eoa>.sealed` in `TOTALRECLAW_STATE_DIR` or `~/.totalreclaw`). It stays after a restart and is read again before each write. If it cannot be read, saves go on and the answer says so (#1075).
