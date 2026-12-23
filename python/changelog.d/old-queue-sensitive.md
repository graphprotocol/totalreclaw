### Fixed

- **Facts queued by an older version are checked for sensitive data before they are stored (#986 follow-up).** The retry queue now runs the sensitive-data check on each entry, including its reason, entity names and summary lists. You are told how many waiting memories were not stored for this reason. A queue entry of an unknown shape is handled alone, and an entry waits while the check cannot run.
