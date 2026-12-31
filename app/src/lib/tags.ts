/**
 * Keyed search tags and content fingerprint of a memory that the app writes
 * again (pin, unpin, retype, set-scope). Everything comes from core; nothing
 * here hashes anything. The tags are built from the decrypted memory and are
 * never copied from the old row.
 *
 * WRITE-path module: reached only via a dynamic `import()` from `api.ts`.
 */
import type { SessionKeys, TagKeys } from "./types";
import { bytesToHex, decryptBlob } from "./crypto";
import type { Core } from "./wasm";
import { PageError } from "./pageError";

/** Dimensions of the one embedding model that clients write. */
export const EMBEDDING_DIMS = 640;

const UNREADABLE_EMBEDDING =
  "This memory cannot be changed here. Ask your agent to change it. Nothing was changed.";

/** The stored vector of the old row. Absent is allowed; unreadable is not. */
function storedEmbedding(core: Core, encrypted: string | undefined, key: Uint8Array): Float64Array | null {
  if (!encrypted) return null;
  let vector: Float32Array;
  try {
    vector = core.decodeEmbeddingUniversal(decryptBlob(encrypted, key));
  } catch {
    throw new PageError(UNREADABLE_EMBEDDING);
  }
  if (vector.length !== EMBEDDING_DIMS) throw new PageError(UNREADABLE_EMBEDDING);
  return Float64Array.from(vector);
}

export function keyedIndex(
  core: Core,
  claimJson: string,
  encryptedEmbedding: string | undefined,
  keys: SessionKeys & { tagKeys: TagKeys },
): { blindIndices: string[]; contentFp: string } {
  const claim = JSON.parse(claimJson) as { text: string; entities?: Array<{ name?: unknown }> };
  const vector = storedEmbedding(core, encryptedEmbedding, keys.encryptionKey);
  const indexer = new core.WasmBlindIndexer(bytesToHex(keys.encryptionKey));
  try {
    const tags: string[] = [...indexer.stemTags(claim.text)];
    if (vector) {
      const hasher = new core.WasmLshHasher(bytesToHex(keys.tagKeys.lshSeed), EMBEDDING_DIMS);
      try {
        tags.push(...hasher.hashKeyed(vector));
      } finally {
        hasher.free();
      }
    }
    for (const entity of claim.entities ?? []) {
      if (typeof entity?.name === "string" && entity.name) tags.push(indexer.entityTag(entity.name));
    }
    return {
      blindIndices: core.sortDedupTags(tags),
      contentFp: core.generateContentFingerprintV2(claim.text, bytesToHex(keys.tagKeys.dedupKey)),
    };
  } finally {
    indexer.free();
  }
}
