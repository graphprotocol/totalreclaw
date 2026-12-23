### Fixed

- The automatic capture of OpenClaw chats runs only when a model is configured. Without one it moved the shared mark past chats that nothing had read, so the OpenClaw plugin did not read them either. `totalreclaw_status` now says when the capture is off and why (#1061).
- The mark also stays when the model is refused (HTTP 401-404, or no credit, a reached spend limit or an ended plan: the server waits 30 minutes, or for a new key) and when a call fails or the answer is empty or cannot be read (5 tries, then the part is given up). An outage (rate limit, server error, time-out, no connection) is retried for 24 hours instead of 5 times. Before, one such call marked the chat as read.
- Chats that an older version already skipped are not read again.
