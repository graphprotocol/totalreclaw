### Changed

- The embedding model is downloaded at one fixed version. Files that are already there are used as before.
- `@huggingface/transformers` must be 4.3.2 or newer, so that a failed download can be tried again.
