### Fixed

- **One broken stored vector no longer stops a recall.** An embedding with a NaN or infinite number gave a similarity without an order, and ranking could panic. `cosine_similarity_f32` (WASM `cosineSimilarity`, PyO3 `cosine_similarity`) now returns 0 when the result is not finite.
