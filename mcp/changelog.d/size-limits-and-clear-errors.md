### Fixed

- **Size limits.** Each list entry of a session summary is cut at 512 characters, as the narrative is; its session id is cut at 256. Pin, unpin, retype and set_scope say that a memory is too long to change before anything is sent.
- **Clear errors.** A `totalreclaw_debrief` item that could not be prepared is in `results`. In the managed service, a debrief with an item that could not be prepared and nothing stored, or with a write that was not accepted, has an `error`. `totalreclaw_remember` refuses `fact` together with `facts`, and a `replaces` that is not text. Self-hosted `totalreclaw_import` answers `success: false` when there were errors and nothing was stored, and a JSON parse error does not quote the content.
