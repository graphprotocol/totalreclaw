### Added

- `TotalReclaw.from_bundle(..., strict=True, server_url=..., state_dir=...)`: a client for a service that holds several vaults in one process. It reads no `TOTALRECLAW_*` variable, keeps its state files in the given folder, only signs in (no recovery key header), and `close()` signs out. It takes `chain_id` and `data_edge_address`; the billing answer must name the same two, else nothing is sent.
- The one-minute limit for reading a changed contract address again now counts per client, not per process.
