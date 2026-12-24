### Fixed

- **The extraction uses only the model provider that you chose.** Turns, the session summary, imports and the status all use the provider that Hermes is set to, with that provider's own key, at `model.base_url`, that provider's variable or its default. `HERMES_HOME`, the active profile and `active_provider` are honoured. **After this update, automatic memory can be off until that provider has a key** (or a model, or an address for a custom server). `totalreclaw_status` and `totalreclaw extraction-model` say so and name what to set.
