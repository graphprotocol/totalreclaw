### Fixed

- The embedding model loads on a Mac with Apple silicon, on Linux ARM and on Windows, not only on Linux x64 (#1181). The download no longer holds an image library that was built for one platform. It still does not load on an Intel Mac.
- `/totalreclaw status` says when the embedding model did not load. Search then matches words only.

### Changed

- The embedder runtime download is about 115 MB instead of 170 MB.
