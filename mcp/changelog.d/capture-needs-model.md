### Fixed

- The automatic capture of OpenClaw chats runs only when a model is configured. Without one it moved the shared mark past chats that nothing had read, so the OpenClaw plugin did not read them either. `totalreclaw_status` now says when the capture is off and why (#1061).
