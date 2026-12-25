### Fixed

- An import started from chat now runs in the background on every Hermes version. When Hermes runs TotalReclaw's tools through its tool registry (seen on Hermes 1.1.0), a large import said "started in background" and never ran, and each retry was refused until a restart.
- The status of an import run in parts with `totalreclaw_import_batch` no longer stays "failed" after the refused part was run again and stored.
- Closing Hermes while an import runs records the import as stopped, instead of ending with a crash.
