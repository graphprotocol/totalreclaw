### Fixed

- **A forget that comes while a write is tried a second time is no longer missed.** The server now tries a write a second time only when it was refused before it was sent.
- When the service still has the first write of a new account queued and refuses a second one as it is sent, the answer is "not stored"; send it again.
- If the chain drops the creation of a new account, one write fails and the next one creates the account again.
