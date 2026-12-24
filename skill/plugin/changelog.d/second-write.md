### Fixed

- **A new user's first save is tried again when the service does not see the new account yet (AA20).**
- **A forget that comes while a save is tried a second time is no longer missed** (AA10): the second try runs only when the first was refused before it was sent.
- **The same for a save that is tried again after a nonce clash** (AA25): a forget during the wait now stops the second try.
- **A save of several memories is no longer split and sent again after AA10 or AA20**, and a send that the service is already processing is not reported as not stored.
