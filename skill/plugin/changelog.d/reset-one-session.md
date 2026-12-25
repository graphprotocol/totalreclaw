### Fixed

- OpenClaw 2026.12: after `/new` the next reset read the whole chat again, stored memories again and summarised ended sessions again. A reset now reads and summarises only the session that ends.
- The same text is no longer stored twice when the embedding model is not available.
- A gateway stop while a reset is still being read logs how many messages are not read. A refused model call is not repeated, and a session summary reply that cannot be read is logged.
