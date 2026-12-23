### Fixed

- **A stopped Hermes import keeps what it already stored** ([#1099](https://github.com/graphprotocol/totalreclaw/issues/1099)). Finished parts are recorded after each write, not only after the whole batch, so the next run does not extract them again.
- **Session summaries.** The model is no longer asked for a summary after the monthly allowance is used up, a summary counts as written only when it is stored, and an import that goes on uses the same session id.
- **A refusal or error that the model sends as JSON** no longer counts as "nothing to save"; the part stays open.
