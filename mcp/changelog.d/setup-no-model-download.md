### Fixed

- **`setup` no longer downloads the embedding model.** With an unreachable or broken download it crashed after "Setup complete!", and it fetched a file the server does not use. The model is downloaded on first use, as before.
