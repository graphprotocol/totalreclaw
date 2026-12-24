### Fixed

- **A stopped Hermes import keeps what it already stored** ([#1099](https://github.com/graphprotocol/totalreclaw/issues/1099)). Finished parts are recorded after each write, not only after the whole batch, so the next run does not extract them again.
- **A missing session summary is said.** The import answer and its status say how many conversations have no summary, also after a stop or a second batch call. Their memories are stored. A summary is tried once per run and is never written a second time.
- **A second import of the same source and account is refused while one runs.**
- **An empty answer with extra notes** from the model counts as "nothing to save"; one with an error or a refusal keeps the part open.
- **The finished notice and the saved note also say what was left out**: conversations without a summary, a summary that may not be stored, and what was given up.
- **An aborted import stops before its next write**, and a new one can start as soon as the result is saved.
- **A part is only given up when the model works**: after 5 runs in which the model answered usably for another part but not for this one. An error from the model and a bad model for every part never count, so an import of one part is never given up. The message names the dates of the conversations (the titles are in `totalreclaw_import_status`), and `include_given_up` reads the parts again.
