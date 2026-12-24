### Changed

- **As soon as you have a second Hermes profile, automatic memory is off**, unless each profile runs alone (`gateway.standalone: true`). Tools that need no model still work. You get one notice in the chat, at most once a day. The group rule is the same with several profiles. A tool call of a profile with other vault settings is refused.

### Fixed

- A provider that Hermes calls for us gets no call when its stored sign-ins have different addresses, or when it cannot be told which one Hermes takes.
- A provider that Hermes calls for us gets no call without a sign-in in Hermes, or when its address variable and `model.base_url` differ. `totalreclaw_status` gives the reason, and the facts wait.
- With an older Hermes, the reason says to update Hermes or to name a provider that TotalReclaw can call.
- Queued conversations of an older version are added only under the default Hermes folder. `totalreclaw_status` counts the ones that wait for another folder, and you get one notice.
- A sign-in that you make during a long session now starts the queued work after the next extraction.
- A `custom` provider on this computer with no model name in the config now works when the server has one model, as in Hermes.
- The request for the model list of a local server takes 3 seconds at most, and the answer is kept for a minute.
