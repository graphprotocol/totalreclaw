/**
 * The `replaces` lookup for `memory_save`, with its I/O injected (index.ts
 * boots the plugin on import). Maps a fact id to `exists` (with its pin
 * state) / `missing` / `inactive`.
 *
 *  - Another owner's id, an unknown id and a digest blob are `missing`
 *    (a digest is not a memory; `memory_get` refuses it the same way).
 *  - A tombstoned fact is `inactive`.
 *  - A blob that cannot be decrypted or read throws: the gate then refuses
 *    the write (fail closed on pin state).
 */
import type { ReplaceLookup } from './explicit-gate.js';

export interface ReplaceLookupDeps {
  /** Managed (subgraph) mode: fetch one fact by id, any state, owner-scoped. Null when absent. */
  fetchSubgraphFact?: (id: string) => Promise<{ encryptedBlob: string; isActive: boolean } | null>;
  /** Self-hosted mode: a trapdoor search by id (no get-by-id exists). */
  searchSelfHosted?: (id: string) => Promise<string | null>; // encrypted blob hex, or null when not found
  decrypt: (hexBlob: string) => string;
  isDigest: (plain: string) => boolean;
  isPinned: (plain: string) => boolean;
}

export function buildReplaceLookup(deps: ReplaceLookupDeps): (id: string) => Promise<ReplaceLookup> {
  return async (id) => {
    let blob: string | null = null;
    if (deps.fetchSubgraphFact) {
      const fact = await deps.fetchSubgraphFact(id);
      if (!fact) return { status: 'missing' };
      if (fact.isActive === false) return { status: 'inactive' };
      blob = fact.encryptedBlob;
    } else if (deps.searchSelfHosted) {
      blob = await deps.searchSelfHosted(id);
    }
    if (!blob) return { status: 'missing' };
    const plain = deps.decrypt(blob.startsWith('0x') ? blob.slice(2) : blob);
    if (deps.isDigest(plain)) return { status: 'missing' };
    return { status: 'exists', pinned: deps.isPinned(plain) };
  };
}
