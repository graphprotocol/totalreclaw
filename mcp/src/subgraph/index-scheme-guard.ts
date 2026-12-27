/**
 * internal#573: constants for the pin / unpin / retype / set_scope guard.
 *
 * The guard refuses to rewrite a fact unless it is confirmed to carry keyed
 * blind indices (`Fact.indexScheme == 1`). Re-writing an unkeyed fact would
 * leave a keyed twin next to a legacy original.
 */

/** Does not suggest saving the memory again: re-storing old text would create a twin. */
export const INDEX_SCHEME_UNCONFIRMED_MSG =
  'This cannot be done right now. Nothing was changed.';

/** The index answered: the memory is not of scheme 1. Waiting does not help. */
export const INDEX_SCHEME_OLDER_MSG =
  'An older version of TotalReclaw saved this memory, so it cannot be changed here. Nothing was changed.';

/** The index answered: the row is not active any more. */
export const MEMORY_REMOVED_MSG = 'This memory was already removed. Nothing was changed.';

export const INDEX_SCHEME_UNCONFIRMED_CODE = 'index_scheme_unconfirmed' as const;

import type { RecentWrites } from './recent-writes.js';

/**
 * Build the `fetchIndexScheme` dep for pin / unpin / retype / set_scope.
 *
 * A fact in this process's `RecentWrites` record was encoded by this running
 * process, so it is keyed by construction: pass without a query. (A query
 * could land on an indexer that has not caught up and wrongly refuse a pin
 * issued right after a remember.) Anything else asks the subgraph.
 */
export function createIndexSchemeLookup(opts: {
  owner: string;
  cache: RecentWrites;
  lookupSubgraph: (factId: string) => Promise<number | 'removed' | null>;
}): (factId: string) => Promise<number | 'removed' | null> {
  const { owner, cache, lookupSubgraph } = opts;
  return async (factId: string) => {
    if (cache.get(owner, factId)) return 1;
    return lookupSubgraph(factId);
  };
}
