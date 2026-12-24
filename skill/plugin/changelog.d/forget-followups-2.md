### Fixed

- **Forget follow-ups.** A memory digest that could not be rebuilt after a forget is tried again at the next session start. When automatic extraction leaves memories out because of a forget, one log line says how many. An old forgotten list from an earlier Hermes is named in a warning.
- Pin, unpin, retype and set_scope send the removal and the new memory as one operation, so a refused send can no longer remove the memory without storing the new one.
- Search and automatic recall compare only the ranked results with the forgotten list, which is much faster with a long list.
- A vault read that fails no longer stores an empty digest.
- A forgotten reason no longer drops the whole fact. A confirmed save releases every list entry it repeats. Pin, retype and set_scope say when the list cannot be read (#934).
