### Fixed

- **The second memory of a new account no longer fails.** It could be refused with "Smart Account has already been deployed. Not stored; send it again." The server now remembers that the account exists once a write is confirmed, and tries once more when nothing was sent.
