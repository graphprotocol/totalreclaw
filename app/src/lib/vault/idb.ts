/**
 * At-rest store for the passkey-wrapped vault. Holds ONLY wrapped keys +
 * public metadata — never a plaintext key, never the mnemonic (design §4.5).
 * Backed by idb-keyval (IndexedDB). One record per Smart Account.
 */
import { get, set, del, delMany, keys, createStore, promisifyRequest } from "idb-keyval";
import type { WrappedKey } from "../auth/wrap";
import { PageError } from "../pageError";

export interface VaultRecord {
  v: 1;
  /** lowercase 0x-prefixed Smart Account (CREATE2) address */
  smart_account: string;
  chain_id: number;
  /** base64url of the WebAuthn credential id */
  credential_id: string;
  wrapped_vault_key: WrappedKey;
  wrapped_auth_key: WrappedKey;
  wrapped_master_key: WrappedKey;
  /** Search-tag keys (see `TagKeys`). Absent on records of earlier builds. */
  wrapped_lsh_seed?: WrappedKey;
  wrapped_dedup_key?: WrappedKey;
  created_at: number; // unix seconds
}

const PREFIX = "totalreclaw-spa:vault:";

/**
 * Defense-in-depth sliding TTL on the wrapped-key record (#440).
 *
 * The record already stores only passkey-wrapped keys — the mnemonic is NEVER
 * at rest (design §4.5) — so this is not a primary secrets control. It bounds
 * how long an abandoned device's wrapped keys survive in IndexedDB: a record
 * older than this is treated as absent on load (deleted; the UI falls back to
 * the normal passkey re-bootstrap / recovery-phrase flow).
 * `refreshVaultRecordTtl` bumps `created_at` on every successful passkey
 * unlock, so an actively-used vault never ages out — only an idle one does.
 */
export const VAULT_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

const recordKey = (sa: string) => PREFIX + sa.toLowerCase();

/**
 * The recovery phrase is never stored on the device, in any form, wrapped or
 * not. No build of this app ever wrote one; this is the guard that keeps it so.
 * Any such field is dropped from every write and hidden from every read. Other
 * unknown fields pass through (a newer build's record must survive this one).
 */
const PHRASE_FIELDS = ["wrapped_phrase", "phrase", "mnemonic", "recovery_phrase"];

function withoutPhrase(rec: VaultRecord): VaultRecord {
  return Object.fromEntries(Object.entries(rec).filter(([k]) => !PHRASE_FIELDS.includes(k))) as unknown as VaultRecord;
}

export async function saveVaultRecord(rec: VaultRecord): Promise<void> {
  await set(recordKey(rec.smart_account), withoutPhrase(rec));
}

/**
 * Is a record past its TTL? The clock is injected so the boundary is testable
 * exactly: a record whose age EQUALS the TTL is still live (strict `>`).
 */
export function isVaultRecordExpired(rec: VaultRecord, now: number): boolean {
  return now - rec.created_at > VAULT_RECORD_TTL_SECONDS;
}

/**
 * Sliding-TTL refresh: bump `created_at` to now and re-save. Call on every
 * successful passkey unlock so an active vault never ages out (#440). Wrapped
 * keys are carried through byte-identical — only the timestamp moves.
 *
 * Re-reads the record and saves it in ONE transaction: if another tab forgot
 * this device, or enrolled a new passkey, since `rec` was loaded, nothing is
 * written. A refresh must never bring a forgotten record back.
 */
export async function refreshVaultRecordTtl(rec: VaultRecord): Promise<void> {
  const key = recordKey(rec.smart_account);
  // idb-keyval's own default database and store.
  await createStore("keyval-store", "keyval")("readwrite", async (store) => {
    const current = (await promisifyRequest(store.get(key))) as VaultRecord | undefined;
    if (current?.credential_id !== rec.credential_id) return;
    store.put({ ...withoutPhrase(current), created_at: nowSeconds() }, key);
    await promisifyRequest(store.transaction);
  });
}

/** Return `rec` only if it is live; otherwise delete it (treated as absent) and return null. */
async function liveOrNull(rec: VaultRecord | null): Promise<VaultRecord | null> {
  if (!rec) return null;
  if (!isVaultRecordExpired(rec, nowSeconds())) return withoutPhrase(rec);
  await del(recordKey(rec.smart_account));
  return null;
}

/** Load by Smart Account, or (when omitted) the first vault on this device. */
export async function loadVaultRecord(smartAccount?: string): Promise<VaultRecord | null> {
  if (smartAccount) {
    const rec = ((await get<VaultRecord>(recordKey(smartAccount))) as VaultRecord | undefined) ?? null;
    return liveOrNull(rec);
  }
  const all = await keys();
  const first = all.map(String).find((k) => k.startsWith(PREFIX));
  if (!first) return null;
  const rec = ((await get<VaultRecord>(first)) as VaultRecord | undefined) ?? null;
  return liveOrNull(rec);
}

/**
 * Any live wrapped-key record on this device? Expired records encountered here
 * are treated as absent — deleted — so a device whose only record has aged out
 * reports `false` and the UI falls back to bootstrap/recovery (#440).
 */
export async function hasAnyVault(): Promise<boolean> {
  const all = await keys();
  const vaultKeys = all.map(String).filter((k) => k.startsWith(PREFIX));
  let anyLive = false;
  for (const k of vaultKeys) {
    const rec = (await get<VaultRecord>(k)) as VaultRecord | undefined;
    if (rec && !isVaultRecordExpired(rec, nowSeconds())) {
      anyLive = true;
    } else if (rec) {
      await del(k); // expired → purge
    }
  }
  return anyLive;
}

/** Thrown instead of storing a second vault beside a live one. */
export class OtherVaultOnDeviceError extends PageError {
  constructor() {
    super(
      "This device already has a different vault. Unlock that one, or use “Forget this device” on the unlock page first. You need its recovery phrase to open it again.",
    );
    this.name = "OtherVaultOnDeviceError";
  }
}

/**
 * One vault per device: refuse `smartAccount` when a live record for another
 * vault exists and none for this one. With two records, "the first vault on this
 * device" is whichever key sorts first, so a passkey unlock could open the wrong
 * one. A device that already has both (older builds) can still open either.
 */
export async function assertNoOtherVault(smartAccount: string): Promise<void> {
  if (await loadVaultRecord(smartAccount)) return;
  if (await hasAnyVault()) throw new OtherVaultOnDeviceError();
}

const APP_PREFIX = "totalreclaw-spa:";

/**
 * "Forget this device": remove EVERY local record of this app, not only the open
 * vault's. Covers other, expired and unreadable vault records, and this app's
 * localStorage and sessionStorage entries. Throws if anything could not be
 * removed. On-chain data is untouched.
 */
export async function clearLocalRecords(): Promise<void> {
  await delMany((await keys()).filter((k) => String(k).startsWith(APP_PREFIX)));
  for (const storage of [localStorage, sessionStorage]) {
    for (const k of Object.keys(storage)) if (k.startsWith(APP_PREFIX)) storage.removeItem(k);
  }
}

/** Remove a vault's wrapped keys from THIS device. On-chain data is untouched. */
export async function clearVault(smartAccount: string): Promise<void> {
  await del(recordKey(smartAccount));
}
