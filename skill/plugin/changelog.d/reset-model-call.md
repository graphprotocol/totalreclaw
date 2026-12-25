### Fixed

- OpenClaw 2026.12: the extraction before `/new` could fail, and the last turns were lost. The plugin now makes the call outside the work of the hook, with OpenClaw's own function for that, so a finished command or turn no longer stops it.
- A failed model call is logged with OpenClaw's error code. A failed session summary is logged too.
