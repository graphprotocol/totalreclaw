### Fixed

- **Facts queued by an older version are checked for sensitive data before they are stored (#986 follow-up).** The retry queue now runs the sensitive-data check on each entry, including its reason, entity names and summary lists.
