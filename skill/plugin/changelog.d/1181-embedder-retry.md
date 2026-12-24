### Fixed

- When the new embedder bundle cannot be fetched, an older one that works is used again, also after one failed model download. The log gives a new reason when the reason changes.
- A bundle that arrives with a wrong hash is downloaded again after a pause that grows to 6 hours. A restart tries at once.
