/**
 * Keyed search tags (index scheme 1, internal#573).
 *
 * The one place that makes the tags, query trapdoors and content fingerprint
 * that leave this server. Every value comes from `@totalreclaw/core`; nothing
 * here hashes anything.
 */

import {
  WasmBlindIndexer,
  generateContentFingerprintV2,
  generateSearchTrapdoorsKeyed,
  sortDedupTags,
} from '@totalreclaw/core';
import type { LSHHasher } from './lsh.js';

export class KeyedTagger {
  // Private fields: a logged or serialised tagger shows no key material.
  readonly #indexer: WasmBlindIndexer;
  readonly #dedupKeyHex: string;
  readonly #lsh: LSHHasher;

  constructor(encryptionKey: Buffer, dedupKey: Buffer, lsh: LSHHasher) {
    this.#indexer = new WasmBlindIndexer(encryptionKey.toString('hex'));
    this.#dedupKeyHex = dedupKey.toString('hex');
    this.#lsh = lsh;
  }

  /** The tags of a fact that is written: sorted, without doubles. */
  factTags(text: string, embedding?: number[], entityNames: string[] = []): string[] {
    const tags: string[] = [...this.#indexer.stemTags(text)];
    if (embedding && embedding.length > 0) tags.push(...this.#lsh.hashKeyed(embedding));
    for (const name of entityNames) tags.push(this.#indexer.entityTag(name));
    return sortDedupTags(tags);
  }

  /** The trapdoors of a search: the final list. */
  queryTrapdoors(query: string, queryEmbedding: number[], entityNames: string[] = []): string[] {
    return generateSearchTrapdoorsKeyed(
      query,
      entityNames,
      new Float32Array(queryEmbedding),
      this.#indexer,
      this.#lsh.wasmHasher,
    );
  }

  entityTag(name: string): string {
    return this.#indexer.entityTag(name);
  }

  contentFp(text: string): string {
    return generateContentFingerprintV2(text, this.#dedupKeyHex);
  }
}
