### Fixed

- **An extraction that never ends no longer stops automatic memory for its session (#1104).** After 15 minutes without progress the session is free for the next run. The stuck run stores nothing that it had not begun to store, and cannot move the read mark. A store that was already under way is waited for by the next run. A part can still be lost when the host compacts or resets the history while a run hangs.
