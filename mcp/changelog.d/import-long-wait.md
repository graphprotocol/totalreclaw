### Fixed

- Importing an export file: when the service is busy, the import waits as long as the service asks and goes on by itself, while the app stays open. Its status says how many memories are in and when it goes on. Two sends in a row without a confirmation stop it, and so does a service that stays unavailable.
