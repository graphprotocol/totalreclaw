### Fixed

- **Recall no longer ranks a memory lower when it repeats a word of the search** (#1069). The keyword part of the ranking counted every occurrence of a word, not the number of memories that contain it, so the weight of a repeated word could become negative. The ranking changes in every client that ranks with core (`rerank`, `rerankWithConfig` / `rerank_with_config`).
