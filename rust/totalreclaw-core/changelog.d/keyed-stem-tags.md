### Changed

- Keyed search tags (index scheme 1): English stop words get no stem tag, on writes as well as on queries. A text of stop words only has no stem tags.
- `query_stem_tags` (WASM `queryStemTags`) is removed. `stem_tags` is used for writes and queries.

### Added

- Shared payload parse cases for index scheme 1 in `tests/parity/fixtures/payload-grammar-v1.json`, for the programs that apply the scheme rule to a payload.
