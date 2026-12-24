### Changed

- **Automatic memory is off when one Hermes process serves several profiles** (`multiplex_profiles`). `totalreclaw_status` says so. A tool call still works when Hermes says which profile it is for.

### Fixed

- A provider that Hermes calls for us gets no call when its stored sign-ins have different addresses, or when it cannot be told which one Hermes takes.
- A provider that Hermes calls for us gets no call without a sign-in in Hermes, or when its address variable and `model.base_url` differ. `totalreclaw_status` gives the reason, and the facts wait.
- With an older Hermes, the reason says to update Hermes or to name a provider that TotalReclaw can call.
