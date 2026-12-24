### Changed

- Automatic memory uses the agent's main model unless `plugins.entries.totalreclaw.config.extraction.llm` names another one. OpenClaw makes the call (2026.5.12 and newer), so the plugin needs no key of its own for it. For a cheaper model of the same provider, set for example `extraction.llm: { "provider": "openai", "model": "gpt-4.1-mini", "apiKey": "${OPENAI_API_KEY}" }`.
- The extraction uses only the model provider that you chose: the provider of OpenClaw's main model, or the one in `extraction.llm`. An agent gets automatic memory only when its model is of the same provider as the main model, unless `extraction.llm` names a provider or an address.
- With several keys for one provider, the default agent's key is used.
- Automatic memory can be off after the update. `/totalreclaw status` and the gateway log say why and what to set.
- `openclaw totalreclaw import` names the provider of the main model in its question, and it stops when the model provider changes while it runs.
