### Fixed

- The embedder bundle is unpacked as a stream. It no longer needs more than twice its unpacked size in memory, which could stop a gateway on a small server.
- A download that is slow but still moving is no longer stopped after 10 minutes. One that gets no data for 2 minutes is.
- A sign-in page or other wrong answer for the bundle manifest no longer stops all tries until a restart.
- A failed unpack leaves no files behind.
