### Fixed

- The embedder bundle is unpacked as a stream. It no longer needs more than twice its unpacked size in memory, which could stop a gateway on a small server.
- A download that is slow but still moving is no longer stopped after 10 minutes. One that gets no data for 2 minutes is.
- A sign-in page or other wrong answer for the bundle manifest no longer stops all tries until a restart.
- A failed unpack leaves no files behind.
- A save tries the download itself when a background try failed a moment before, so the memory is not stored without a vector.
- The log says when the new bundle could not be fetched and an older one stays in use.
- A download folder that was left behind is removed after an hour, also when its process number is in use again.
- A stop or restart while the new bundle is put in place no longer leaves you without a bundle.
- Too little free disk space is said in the log and nothing is downloaded. A download that is larger than the release names is stopped.
