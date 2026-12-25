### Fixed

- The status of an import run in parts also reads "completed" when a refused part is run again after the last one, and it keeps a part open when only a piece of its range was run again.
- While an import waits because the relay asked it to, the estimated rest time includes the wait.
- An import whose process ended during such a wait no longer reads as running; the status says how to resume it.
