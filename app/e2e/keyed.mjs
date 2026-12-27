/**
 * Keyed search tags (index scheme 1) for the staging scripts in this folder.
 * The same rule as `src/lib/tags.ts`; everything comes from core.
 */
export const INDEX_SCHEME_HEADER = { "X-TotalReclaw-Index-Scheme": "1" };

/** A made-up 640-value vector: the scripts need a real one, not a good one. */
const testVector = () => Float32Array.from({ length: 640 }, (_, i) => Math.sin(i + 1));

/** The encrypted form of it, as the other clients store it (base64). */
export function encryptedTestEmbedding(core, keys) {
  return core.encrypt(core.encodeEmbeddingCanonical(testVector()), keys.encryption_key);
}

/** `keys` is `core.deriveKeysFromMnemonic(...)` plus `lsh_seed`. */
export function keyedIndex(core, keys, claimText, encryptedEmbedding) {
  const indexer = new core.WasmBlindIndexer(keys.encryption_key);
  const tags = [...indexer.stemTags(claimText)];
  if (encryptedEmbedding) {
    const vector = core.decodeEmbeddingUniversal(core.decrypt(encryptedEmbedding, keys.encryption_key));
    const hasher = new core.WasmLshHasher(keys.lsh_seed, 640);
    tags.push(...hasher.hashKeyed(Float64Array.from(vector)));
  }
  return {
    blind_indices: core.sortDedupTags(tags),
    content_fp: core.generateContentFingerprintV2(claimText, keys.dedup_key),
  };
}
