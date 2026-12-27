### Added

- Every relay request carries `X-TotalReclaw-Index-Scheme: 1`. When the relay refuses the plugin as too old (HTTP 426), search, save, automatic recall (once per session) and `tr` say to update, and nothing is read as an empty vault.
- The "too old" notice says that nothing new is saved until the update. It goes to a direct chat only, and ends when the relay accepts a request again (asked again after an hour).
- A memory too large to send is refused with its own message; other memories are stored as before.
