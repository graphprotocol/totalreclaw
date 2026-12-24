### Added

- **Automatic memory works with more of your Hermes providers, such as Nous.** When `model.provider` names a provider that TotalReclaw has no table entry for, the extraction calls it through Hermes, with Hermes' own sign-in. It still uses only the model provider that you chose. When your Hermes version cannot do this, `totalreclaw_status` says that the provider cannot be used, as before.
