### Fixed

- OpenClaw 2026.12: the extraction before `/new` could fail, and the last turns were lost. The plugin now calls the model through OpenClaw from a context of its own, so a finished command or turn no longer stops the call.
- A failed model call is logged with OpenClaw's error code. A failed session summary is logged too.
