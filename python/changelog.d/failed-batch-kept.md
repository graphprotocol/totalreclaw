### Fixed

- **Facts of a failed write are kept for a later try (#1063).** When automatic extraction cannot store a batch and it is proven that nothing was stored (the sponsorship or the bundler refused it, the op reverted or was dropped, or the relay could not be reached before the send), the facts go to the encrypted retry queue instead of being dropped. `totalreclaw_debrief` now says when the model could not be reached, instead of "not enough signal".
