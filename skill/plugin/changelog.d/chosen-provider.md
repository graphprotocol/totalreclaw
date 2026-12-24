### Changed

- The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `plugins.entries.totalreclaw.config.extraction.llm`. Its key is read from the provider config, the auth profiles or the environment; a server on your own network needs none. Automatic memory can be off after the update until that provider has a key. `/totalreclaw status` and the gateway log say what to set.
