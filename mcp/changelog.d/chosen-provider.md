### Changed

- The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `plugins.entries.totalreclaw.config.extraction.llm`, both read from `openclaw.json` (comments and trailing commas are accepted). Automatic capture of OpenClaw chats can be off after the update until that provider has a key, or while `openclaw.json` cannot be read. `totalreclaw_status` says what to set.
- An agent whose own model is of another provider than the default model is not captured unless `extraction.llm` is set.
