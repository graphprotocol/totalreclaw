### Fixed

- When the memory service does not answer, most memory tools now reply within about 50 seconds instead of 40 to 130. Each read inside a tool call waits 20 seconds, and the call stops asking after one that got no answer.
- A tool that cannot reach the service says "TotalReclaw cannot reach the memory service now; do not say that there are no memories.", with the cause in `cause`. Some tools answered with an empty error text.
- Automatic recall that could not read gives the same sentence in a direct chat, instead of nothing.
- `totalreclaw_status` gives the same sentence when the billing answer has no account data. It replied `'tier'`.
- `totalreclaw_remember` still stores when the existing memories cannot be read, and now says so (`duplicate_check: "not_done"`).
- When one search request gets no answer, the memories already found are still read. A search that could not read everything says so: `incomplete` on recall, `duplicate_check: "not_done"` on a save.
- A write that replaces a memory no longer waits 30 seconds for checks that are not asked.
