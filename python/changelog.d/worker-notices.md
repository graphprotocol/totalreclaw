### Fixed

- **Notices of the background worker reach you.** Messages such as "monthly writes used up", "could not be saved and were dropped", "not stored because they hold sensitive data" and "saving works again" were lost when the background worker was the one that wrote.
- **A save near a pinned memory is made at once.** `totalreclaw_remember` no longer leaves it to the automatic extraction, which keeps to the pin and did not tell you.
- **A waiting conversation is read again** when something in it was forgotten while it was being saved.
- **Notices about your account go to your direct chat.** In an allowed group they wait, unless there was no direct chat for a day. After a restart this starts again with your first direct message.
- **A conversation read again** gets one session summary, and is read at most three more times.
