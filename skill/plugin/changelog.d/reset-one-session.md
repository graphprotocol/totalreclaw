### Fixed

- OpenClaw 2026.12: after `/new` the next reset read the whole chat again, stored memories again and summarised ended sessions again. A reset now reads and summarises only the session that ends.
- A session that could not be read at a reset (no model, a model error) is read again at the next reset (once, if the model fails on it; not if the extraction after a turn has run in between). A long session is read from its start.
- A short session that ended in the same reply as the one before ("done") could be taken as already read and was then not read.
- The same text is no longer stored twice when the embedding model is not available.
- A gateway stop while a reset is still being read logs how many messages are not read. A refused model call is not repeated, and a session summary reply that cannot be read is logged.
