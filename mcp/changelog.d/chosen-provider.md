### Changed

- The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `plugins.entries.totalreclaw.config.extraction.llm`, both read from `openclaw.json` (comments and trailing commas are accepted). Automatic capture of OpenClaw chats can be off after the update until that provider has a key, or while `openclaw.json` cannot be read. `totalreclaw_status` says what to set.
- An agent is captured only when its model is of the same provider as the main model, unless `extraction.llm` names a provider or an address.
- With several keys for one provider, the default agent's key is used.
- Automatic capture is off while `openclaw.json` uses `$include`, which the server does not follow.
