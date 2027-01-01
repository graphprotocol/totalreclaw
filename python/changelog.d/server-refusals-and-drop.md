### Added

- For a service with several vaults: `pii.refuse_all_questions()` makes the sensitive-data, pinned-memory and forgotten-fact checks refuse instead of asking for a confirmation; `complete_forget(..., embed=...)` takes the caller's embedding function; `userop.drop_account(sender)` removes a closed account from the process.
