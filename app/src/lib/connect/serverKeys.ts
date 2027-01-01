/**
 * L3 — phrase-safety. What the vault app does with the server keys of its
 * account: read the list, and revoke one with the owner's signature. It loads
 * the write path, so pages reach it through a dynamic import.
 */
import { getAccount, getServerUrl } from "../api";
import { endSession, signIn, SignInError, signLogin } from "../auth/signIn";
import { PageError, ServiceError, shownText } from "../pageError";
import type { SessionKeys } from "../types";
import { submitCall } from "../userop";
import { loadCore } from "../wasm";
import { readAccountState, type SessionKeyCore } from "./accountKeys";
import { toHex } from "./bytes";
import type { SessionKeyEntry, WithOwnerKey } from "./connections";
import { KEYS_DAILY_LIMIT, NOT_CONFIRMED, notTurnedOff } from "./texts";

/** The calls of core for server keys; a build without them has no server keys. */
interface KeyCore extends SessionKeyCore {
  encodeRevokeSessionKey(account: string, key: string): Uint8Array;
  signUserOp(userOpHashHex: string, ownerKeyHex: string): string;
}

const keyCore = async () => (await loadCore()) as unknown as KeyCore;

/** The account's server keys; null while the account has no key list. */
export async function readServerKeys(keys: SessionKeys): Promise<SessionKeyEntry[] | null> {
  const state = await readAccountState(await keyCore(), keys);
  return state.kind === "upgraded" ? state.keys : null;
}

/**
 * Keys that carry the owner's sign-in: the relay pays for a change of the key
 * list with that, never with the auth key. `done` ends a sign-in made here.
 */
async function signedIn(keys: SessionKeys, withOwnerKey: WithOwnerKey): Promise<{ keys: SessionKeys; done: () => void }> {
  if (keys.signIn) return { keys, done: () => {} };
  const serverUrl = getServerUrl();
  const result = await signIn({
    serverUrl,
    smartAccount: keys.walletAddress,
    sign: (challenge) => withOwnerKey(async (ownerKey) => signLogin(challenge, ownerKey, serverUrl)),
  });
  if (result.kind !== "session") throw new Error("the relay has no sign-in");
  const { token, receivedAt, expiresIn } = result;
  return {
    keys: { ...keys, bearer: token, signIn: { receivedAt, expiresIn } },
    done: () => endSession(serverUrl, token),
  };
}

/**
 * Returns once the chain no longer lists the key; else throws a sentence that
 * never says it is off. `profileChainId` is the chain this build is for.
 */
export async function revokeServerKey(
  keys: SessionKeys,
  withOwnerKey: WithOwnerKey,
  key: string,
  profileChainId: number,
): Promise<void> {
  const core = await keyCore();
  let session: Awaited<ReturnType<typeof signedIn>> | null = null;
  try {
    session = await signedIn(keys, withOwnerKey);
    const chainId = (await getAccount(session.keys)).chain_id ?? keys.chainId;
    if (chainId !== profileChainId) throw new Error(`the relay names chain ${chainId}`);
    const callData = `0x${toHex(core.encodeRevokeSessionKey(keys.walletAddress, key))}`;
    const sign = (hash: string) => withOwnerKey(async (ownerKey) => core.signUserOp(hash, toHex(ownerKey)));
    await submitCall({ callData }, { keys: session.keys, chainId, sign });
  } catch (error) {
    shownText(error); // for the console
    const limit = error instanceof ServiceError && error.detail.includes("session_key_daily_limit");
    throw new PageError(notTurnedOff(limit ? KEYS_DAILY_LIMIT : error instanceof SignInError ? error.message : undefined));
  } finally {
    session?.done();
  }
  // The chain decides, not the receipt.
  const state = await readAccountState(core, keys);
  const gone = state.kind === "upgraded" && !state.keys.some((e) => e.key.toLowerCase() === key.toLowerCase());
  if (!gone) throw new PageError(NOT_CONFIRMED);
}
