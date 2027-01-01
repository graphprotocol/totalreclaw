import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  MemoryScope,
  MemoryTypeV1,
  PinStatus,
  SessionKeys,
  VaultItem,
} from "../lib/types";
import {
  exportAllFacts,
  decryptFacts,
  decryptVault,
  deleteFact,
  batchDeleteFacts,
  setPinStatus,
  retypeFact,
  setFactScope,
  type CurationWriteResult,
} from "../lib/api";
import { toPayloadId } from "../lib/factId";
import { useCrypto } from "../contexts/CryptoContext";
import type { AskPasskey } from "../lib/auth/passkey";
import { bytesToHex } from "../lib/crypto";
import { PageError } from "../lib/pageError";

/** Without a page that has a button, a refused passkey question stays refused. */
const once: AskPasskey = (question) => question();

/**
 * Build the master-key signer for a write. Returns a `(userOpHashHex) =>
 * Promise<sigHex>` that runs a fresh passkey assertion, transiently unwraps the
 * master key, WASM-signs the hash, and zeroes the key — all inside
 * `withMasterKey`. The WASM is lazy-loaded here (write path only). The question
 * comes after requests to the relay, so the page's `ask` runs it.
 */
function useUserOpSigner(ask: AskPasskey): (userOpHashHex: string) => Promise<string> {
  const { withMasterKey } = useCrypto();
  return (userOpHashHex: string) =>
    ask(() =>
      withMasterKey(async (masterPriv) => {
        const { loadCore } = await import("../lib/wasm");
        const core = await loadCore();
        return core.signUserOp(userOpHashHex, bytesToHex(masterPriv));
      }),
    );
}

export const VAULT_QUERY_KEY = ["vault"] as const;
export const VAULT_HISTORY_QUERY_KEY = ["vault", "history"] as const;

/** Decrypted vault. `unreadable` lets the UI tell "nothing stored" apart from
 *  "stored but not readable", so "empty" never lies. */
export interface VaultData {
  items: VaultItem[];
  /** Rows that could not be decrypted or hold no text. */
  unreadable: number;
  /** More memories changed during the read than could be read again. */
  changed?: boolean;
}

export function useVault(keys: SessionKeys | null) {
  return useQuery({
    queryKey: VAULT_QUERY_KEY,
    queryFn: async (): Promise<VaultData> => {
      if (!keys) return { items: [], unreadable: 0 };
      let changed = false;
      const raw = await exportAllFacts(keys, undefined, { onChanged: () => (changed = true) });
      return { ...decryptVault(raw, keys), changed };
    },
    enabled: !!keys,
    staleTime: 30_000,
  });
}

/** Full history incl. tombstoned/superseded facts — for Lineage + the Review
 *  "changed" feed (the active view filters superseded versions out). */
export function useVaultHistory(keys: SessionKeys | null) {
  return useQuery({
    queryKey: VAULT_HISTORY_QUERY_KEY,
    queryFn: async () => {
      if (!keys) return [];
      const raw = await exportAllFacts(keys, undefined, { includeInactive: true });
      return decryptFacts(raw, keys);
    },
    enabled: !!keys,
    staleTime: 30_000,
  });
}

export function useDeleteFact(keys: SessionKeys | null, ask: AskPasskey = once) {
  const qc = useQueryClient();
  const sign = useUserOpSigner(ask);
  return useMutation({
    mutationFn: (factId: string) => {
      if (!keys) throw new PageError("Vault is locked.");
      return deleteFact(factId, keys, sign);
    },
    onSuccess: (_data, factId) => {
      // The cache holds payload ids; the input may be either form.
      const payloadId = keys ? toPayloadId(keys.walletAddress, factId) : factId;
      // The vault cache holds VaultData ({items, unreadable}), not VaultItem[].
      qc.setQueryData<VaultData>(VAULT_QUERY_KEY, (prev) =>
        prev
          ? { ...prev, items: prev.items.filter((it) => it.id !== payloadId) }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: VAULT_HISTORY_QUERY_KEY });
    },
  });
}

export function useBatchDelete(keys: SessionKeys | null, ask: AskPasskey = once) {
  const qc = useQueryClient();
  const sign = useUserOpSigner(ask);
  return useMutation({
    mutationFn: (ids: string[]) => {
      if (!keys) throw new PageError("Vault is locked.");
      return batchDeleteFacts(ids, keys, sign);
    },
    onSuccess: (_data, ids) => {
      const idSet = new Set(
        ids.map((id) => (keys ? toPayloadId(keys.walletAddress, id) : id)),
      );
      qc.setQueryData<VaultData>(VAULT_QUERY_KEY, (prev) =>
        prev
          ? { ...prev, items: prev.items.filter((it) => !idSet.has(it.id)) }
          : prev,
      );
      void qc.invalidateQueries({ queryKey: VAULT_HISTORY_QUERY_KEY });
    },
  });
}

/**
 * Pin/unpin a memory on-chain (A.2 Phase 2 — 2-call supersession batch).
 * On receipt, the cached item is reconciled in place: new fact id, new claim
 * (pin_status + superseded_by), new rawBlob — so an immediate follow-up toggle
 * rebuilds from the CURRENT on-chain blob without a refetch. Idempotent no-ops
 * (already in the target state) resolve without touching the cache.
 */
export function usePinFact(keys: SessionKeys | null, ask: AskPasskey = once) {
  const qc = useQueryClient();
  const sign = useUserOpSigner(ask);
  return useMutation({
    mutationFn: ({ item, target }: { item: VaultItem; target: PinStatus }) => {
      if (!keys) throw new PageError("Vault is locked.");
      return setPinStatus(item, target, keys, sign);
    },
    onSuccess: (result, { item }) => {
      if (result.idempotent) return;
      reconcileSupersession(qc, item.id, result);
    },
  });
}

/** Shared cache reconcile for a supersession write: swap the item in place to
 *  its superseding identity (new fact id, new claim, new rawBlob) so an
 *  immediate follow-up edit rebuilds from the CURRENT on-chain blob without a
 *  refetch. Idempotent no-ops never reach this. */
function reconcileSupersession(
  qc: ReturnType<typeof useQueryClient>,
  oldId: string,
  result: CurationWriteResult,
) {
  qc.setQueryData<VaultData>(VAULT_QUERY_KEY, (prev) =>
    prev
      ? {
          ...prev,
          items: prev.items.map((it) =>
            it.id === oldId
              ? {
                  ...it,
                  id: result.newFactId ?? it.id,
                  claim: result.newClaim ?? it.claim,
                  type: result.newClaim?.type ?? it.type,
                  pinned: result.newClaim?.pin_status === "pinned",
                  rawBlob: result.newBlobHex ?? it.rawBlob,
                  writtenAt: new Date(),
                }
              : it,
          ),
        }
      : prev,
  );
  // History keeps the superseded + tombstoned rows; refetch it.
  void qc.invalidateQueries({ queryKey: VAULT_HISTORY_QUERY_KEY });
}

/**
 * Retype a memory on-chain (A.2 Phase 3 — same 2-call supersession batch as
 * pin). The card's type tag reflects the new type immediately via the in-place
 * cache reconcile. Same-type retypes resolve idempotent without a write.
 */
export function useRetypeFact(keys: SessionKeys | null, ask: AskPasskey = once) {
  const qc = useQueryClient();
  const sign = useUserOpSigner(ask);
  return useMutation({
    mutationFn: ({ item, newType }: { item: VaultItem; newType: MemoryTypeV1 }) => {
      if (!keys) throw new PageError("Vault is locked.");
      return retypeFact(item, newType, keys, sign);
    },
    onSuccess: (result, { item }) => {
      if (result.idempotent) return;
      reconcileSupersession(qc, item.id, result);
    },
  });
}

/**
 * Re-scope a memory on-chain (A.2 Phase 3). "unspecified" clears the scope
 * (the field is omitted on the wire). Same-scope sets resolve idempotent.
 */
export function useSetFactScope(keys: SessionKeys | null, ask: AskPasskey = once) {
  const qc = useQueryClient();
  const sign = useUserOpSigner(ask);
  return useMutation({
    mutationFn: ({ item, newScope }: { item: VaultItem; newScope: MemoryScope }) => {
      if (!keys) throw new PageError("Vault is locked.");
      return setFactScope(item, newScope, keys, sign);
    },
    onSuccess: (result, { item }) => {
      if (result.idempotent) return;
      reconcileSupersession(qc, item.id, result);
    },
  });
}
