### Added

- **A ledger entry can be marked `"strict": true`** (a fact forgotten or asked about in this conversation): every mention of it then counts, in the check of a new write, in the cleaning of a session summary and in the row check. Entries without it behave as before. No client sets it yet.
