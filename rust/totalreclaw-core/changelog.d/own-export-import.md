### Added

- `read_export_file` (WASM `readExportFile`): reads TotalReclaw's own export files (current format, Hermes before it, OpenClaw `tr export`, web vault) into one list, with a count of the entries it cannot use.
- `own_export_gate` (WASM `ownExportGate`): importing those files is open to every plan within the plan's monthly limit; unknown plan or limit stops.
