### Fixed

- **Forget follow-ups.** `memory_search`, `memory_get` and the extraction prompt leave out forgotten and just removed memories. `memory_pin`, unpin, retype, set_scope and the matching `tr` commands are stricter about forgotten memories. A list file that cannot be opened is read again only after a few seconds, and one from a newer version is left in place with a warning that says so.
