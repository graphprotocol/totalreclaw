### Removed

- Every unkeyed tag and write function (breaking). Use the keyed one:
  - `generate_blind_indices`, `generate_query_blind_indices`: `BlindIndexer::stem_tags`
  - `LshHasher::hash`: `hash_keyed`
  - `generate_search_trapdoors`, `generate_expansion_trapdoors`: `generate_search_trapdoors_keyed`, once per query
  - `prepare_fact`, `prepare_fact_with_decay_score`, `prepare_fact_v1`: `prepare_fact_v1_keyed` (Rust), or build the tags and use `encode_fact_protobuf_keyed`
  - `prepare_tombstone`, `prepare_tombstone_v1`, `encode_tombstone_protobuf`: `prepare_tombstone_v1_keyed`, `encode_tombstone_protobuf_keyed`
  - `encode_fact_protobuf`: `encode_fact_protobuf_keyed`
  - `generate_content_fingerprint`, `compute_content_fingerprint`: `generate_content_fingerprint_v2`
- `FactPayload::version` and `DEFAULT_PROTOBUF_VERSION`: every record is version 4. A `version` in the JSON is ignored.

### Changed

- A forget sizes its batch with the keyed tags of a cleaned summary.
