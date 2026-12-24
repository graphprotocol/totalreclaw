### Fixed

- **Memory keeps the last turns of a chat when the gateway restarts.** At a normal stop the turns that were not read yet go to the local encrypted queue, without a model call, and the next start reads them. A chat that was long enough for a summary gets it then. (#1167)
