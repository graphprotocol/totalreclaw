### Fixed

- **A session summary that was not stored says why (#1063).** `totalreclaw_debrief` no longer answers "not enough signal" when saving failed, is waiting, is not confirmed, or the model reply was cut off.
- **A save that never reached the network does not count as a try (#1063).** When a save fails before anything is sent, the facts wait in the queue without using one of their tries. Known limit: a save that was sent and is not confirmed is checked later, not sent again blindly.
- **One refused memory no longer holds up the waiting ones (#1063).** After a group failed twice, the memory that fails is tried alone. A refusal before the send costs no try for a day, then one try a day. You are told when a waiting memory is dropped.
