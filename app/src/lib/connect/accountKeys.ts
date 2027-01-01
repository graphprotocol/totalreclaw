/**
 * L3 — phrase-safety. The server keys of a vault's account, read from the chain
 * through the relay.
 */
import { bundlerRpc, getCode } from "../bundler";
import { ServiceError } from "../pageError";
import type { SessionKeys } from "../types";
import { hexToBytesStrict, toHex } from "./bytes";
import type { SessionKeyEntry } from "./connections";

export type { SessionKeyEntry };

/** The two calls of core that the read needs. */
export interface SessionKeyCore {
  encodeGetSessionKeys(): Uint8Array;
  decodeSessionKeys(answer: Uint8Array): string;
}

/** `new`: no account yet. `stock`: one that cannot take server keys yet. */
export type AccountState = { kind: "new" } | { kind: "stock" } | { kind: "upgraded"; keys: SessionKeyEntry[] };

/**
 * A node's words for a call that reverted. "VM execution error" alone is not
 * taken: some nodes say it for a call that ran out of gas.
 */
const REVERTED = /^bundler eth_call: .*execution reverted/i;

/** The relay did not take the sign-in: one more sign-in can help. */
export const signInRefused = (error: unknown): boolean =>
  error instanceof ServiceError &&
  (error.detail.includes("[sponsorship_owner_sign_in_required]") || / → 401: /.test(error.detail));

/** Throws when the chain cannot be read: no state is guessed. */
export async function readAccountState(core: SessionKeyCore, keys: SessionKeys): Promise<AccountState> {
  const account = keys.walletAddress;
  const code = await getCode(keys, account);
  if (code === "0x" || code === "0x0") return { kind: "new" };
  if (typeof code !== "string" || !code.startsWith("0x")) throw new ServiceError("E2", "account code: no answer");
  let answer: string;
  try {
    const data = `0x${toHex(core.encodeGetSessionKeys())}`;
    answer = await bundlerRpc<string>(keys, "eth_call", [{ to: account, data }, "latest"]);
  } catch (e) {
    // An account without server keys does not know the call.
    if (e instanceof ServiceError && REVERTED.test(e.detail)) return { kind: "stock" };
    throw e;
  }
  const bytes = typeof answer === "string" ? hexToBytesStrict(answer.replace(/^0x/, "")) : null;
  if (!bytes) throw new ServiceError("E2", "account keys: no answer");
  return { kind: "upgraded", keys: JSON.parse(core.decodeSessionKeys(bytes)) as SessionKeyEntry[] };
}

/** Core's judgement of one key, on the entry that the account holds. */
export interface KeyValidCore {
  encodeGetSessionKey(key: string): Uint8Array;
  sessionKeyIsValid(answer: Uint8Array, dataContract: string, now: bigint): boolean;
}

/**
 * Whether the account takes writes of this key to this contract, at `now` (Unix
 * seconds). An account without a key list does not; a failed read throws.
 */
export async function readKeyValid(
  core: KeyValidCore,
  keys: SessionKeys,
  key: string,
  dataContract: string,
  now: number,
): Promise<boolean> {
  const data = `0x${toHex(core.encodeGetSessionKey(key))}`;
  let answer: string;
  try {
    answer = await bundlerRpc<string>(keys, "eth_call", [{ to: keys.walletAddress, data }, "latest"]);
  } catch (e) {
    if (e instanceof ServiceError && REVERTED.test(e.detail)) return false;
    throw e;
  }
  const bytes = typeof answer === "string" ? hexToBytesStrict(answer.replace(/^0x/, "")) : null;
  if (!bytes) throw new ServiceError("E2", "account key: no answer");
  return core.sessionKeyIsValid(bytes, dataContract, BigInt(now));
}
