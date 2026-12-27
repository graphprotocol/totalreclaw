### Added

- `read_export_file` (WASM `readExportFile`): reads TotalReclaw's own export files (current format, Hermes before it, OpenClaw `tr export`, web vault) into one list, with a count of the entries it cannot use.
- `own_export_gate` (WASM `ownExportGate`): importing those files is open to every plan within the plan's monthly limit; unknown plan or limit stops.
- The result says `incomplete` as `yes`, `no` or `unknown` (older files cannot say it), leaves `type` out when the file has none, and counts in `left_out` the values it could not read. Files over 50 MB are refused.
