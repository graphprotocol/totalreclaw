### Fixed
- `openclaw totalreclaw import` stored nothing on OpenClaw 2026.12.19: the command returned while the import still ran, and the model calls were cut off. The command now runs until the import is done, shows its progress, and exits with an error when parts could not be read. A first Ctrl-C lets the running step finish; `--resume <id>` goes on after a stop.
