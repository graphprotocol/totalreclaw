/**
 * L3 — phrase-safety. What the vault app does with the server keys of its
 * account: read the list, and revoke one with the owner's signature. It loads
 * the write path, so pages reach it through a dynamic import.
 */
import { getAccount } from "../api";
import { PageError } from "../pageError";
import type { SessionKeys } from "../types";
import { submitCall } from "../userop";
import { loadCore } from "../wasm";
import { readAccountState, type SessionKeyCore } from "./accountKeys";
import { toHex } from "./bytes";
import type { SessionKeyEntry, WithOwnerKey } from "./connections";

/** The calls of core for server keys; a build without them has no server keys. */
interface KeyCore extends SessionKeyCore {
  encodeRevokeSessionKey(account: string, key: string): Uint8Array;
  signUserOp(userOpHashHex: string, ownerKeyHex: string): string;
}

const keyCore = async () => (await loadCore()) as unknown as KeyCore;

const NOT_CONFIRMED = "Disconnecting is not confirmed yet. Look again in a few minutes.";

/** The account's server keys; none while it has not been upgraded. */
export async function readServerKeys(keys: SessionKeys): Promise<SessionKeyEntry[]> {
  const state = await readAccountState(await keyCore(), keys);
  return state.kind === "upgraded" ? state.keys : [];
}

/** Returns once the chain no longer lists the key; else throws. */
export async function revokeServerKey(keys: SessionKeys, withOwnerKey: WithOwnerKey, key: string): Promise<void> {
  const core = await keyCore();
  const chainId = (await getAccount(keys)).chain_id ?? keys.chainId;
  const callData = `0x${toHex(core.encodeRevokeSessionKey(keys.walletAddress, key))}`;
  const sign = (hash: string) => withOwnerKey(async (ownerKey) => core.signUserOp(hash, toHex(ownerKey)));
  await submitCall({ callData }, { keys, chainId, sign });
  // The chain decides, not the receipt.
  const state = await readAccountState(core, keys);
  const gone = state.kind === "upgraded" && !state.keys.some((e) => e.key.toLowerCase() === key.toLowerCase());
  if (!gone) throw new PageError(NOT_CONFIRMED);
}
