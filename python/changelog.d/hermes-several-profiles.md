### Changed

- **Automatic memory is off when one Hermes process serves several profiles** (`multiplex_profiles`). `totalreclaw_status` says so. A tool call that needs no model still works when Hermes says which profile it is for. The group rule is the same with several profiles.

### Fixed

- A provider that Hermes calls for us gets no call when its stored sign-ins have different addresses, or when it cannot be told which one Hermes takes.
- A provider that Hermes calls for us gets no call without a sign-in in Hermes, or when its address variable and `model.base_url` differ. `totalreclaw_status` gives the reason, and the facts wait.
- With an older Hermes, the reason says to update Hermes or to name a provider that TotalReclaw can call.
- Queued conversations of an older version are added under the Hermes folder of the process that imports them. `totalreclaw_status` counts the ones that wait for another folder, and you get one notice.
- A sign-in that you make during a long session now starts the queued work after the next extraction.
- A `custom` provider on this computer with no model name in the config now works when the server has one model, as in Hermes.
