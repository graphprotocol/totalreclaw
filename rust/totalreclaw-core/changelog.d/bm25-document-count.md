### Fixed

- **Recall no longer ranks a memory lower when it repeats a word of the search** (#1069). The keyword part could give a negative weight to a search word that one memory repeated, so every memory with that word could rank below memories without it. Ranking can change for such searches in every client that ranks with core (`rerank`, `rerankWithConfig` / `rerank_with_config`).
