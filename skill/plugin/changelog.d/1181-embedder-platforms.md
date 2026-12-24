### Fixed

- The embedding model loads on a Mac with Apple silicon, Linux arm64 (glibc) and Windows x64, not only on Linux x64 (#1181). The download no longer holds an image library that was built for one platform. Alpine and Windows on ARM are not tested; an Intel Mac is not supported.
- When the bundle of an older release does not load, the new one is fetched at a later try, without a restart of the gateway.
- `/totalreclaw status` says when the embedding model did not load. Search then matches words only.

### Changed

- The embedder runtime download is about 115 MB instead of 170 MB.
