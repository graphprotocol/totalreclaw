### Fixed

- **A pairing during the start of Hermes is no longer undone by the local migration** ([#1065](https://github.com/graphprotocol/totalreclaw/issues/1065)). The migration stops when the credentials file changed since it read it. The migration, pairing, setup and the start that saves the file again take one lock.
- **Setup writes the credentials file in one step**, readable by the owner only from the start.
