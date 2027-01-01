/**
 * L3 — phrase-safety. Before the keys go to a server with a key of its own: the
 * owner adds that key to the account on the chain, and the chain is asked until
 * it shows it. The owner key signs the sign-in at the relay, which pays for the
 * operation only then, and the operation. It does not leave the page.
 */
import { getAccount, getServerUrl } from "../api";
import { endSession, signIn, signLogin } from "../auth/signIn";
import { ServiceError, shownText } from "../pageError";
import type { SessionKeys } from "../types";
import { submitCall, type AccountCall } from "../userop";
import { loadCore } from "../wasm";
import {
  readAccountState,
  readKeyValid,
  signInRefused,
  type KeyValidCore,
  type SessionKeyCore,
} from "./accountKeys";
import { toHex } from "./bytes";
import { ownerAddress } from "./connections";

/** The factory of every TotalReclaw account (eth-infinitism SimpleAccountFactory, v0.7). */
export const SIMPLE_ACCOUNT_FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985";

/** How long a server key works: as long as our server keeps the vault keys. */
const KEY_LIFETIME_SECONDS = 90 * 86400;
/** The contract's own limit. */
const MAX_KEYS = 8;
const READS = 20;
const READ_EVERY_MS = 3_000;
/** No more reads after this long, however slowly the chain answers. */
const READ_FOR_SECONDS = 90;

/** The calls of core for adding a key. */
interface GrantCore extends SessionKeyCore, KeyValidCore {
  encodeAddSessionKey(account: string, key: string, target: string, validUntil: bigint): Uint8Array;
  encodeUpgradeAndAddSessionKey(
    account: string,
    implementation: string,
    key: string,
    target: string,
    validUntil: bigint,
  ): Uint8Array;
  encodeCreateAccount(owner: string): Uint8Array;
  signUserOp(userOpHashHex: string, ownerKeyHex: string): string;
}

/**
 * `needs-consent`, `needs-key-consent`: the account needs a new key and the
 * user was not asked yet; the first also upgrades the account. `list-full`: 8
 * server keys work already. `not-added`: nothing is known to have changed;
 * another try starts with a read.
 */
export type GrantResult =
  | "on-chain"
  | "needs-consent"
  | "needs-key-consent"
  | "list-full"
  | "daily-limit"
  | "not-added";

/** What the user agreed to: a new key, or the upgrade, which comes with one. */
export type Consent = "key" | "upgrade";

export interface Grant {
  /** The server's key, from its checked proof. */
  sessionKey: string;
  ownerKey: Uint8Array;
  smartAccount: string;
  chainId: number;
  dataContract: string;
  implementation: string;
  consented: Consent | undefined;
  /** True once the page is gone: then nothing is signed. */
  left?: () => boolean;
}

const now = () => Math.floor(Date.now() / 1000);
const pause = () => new Promise((resolve) => setTimeout(resolve, READ_EVERY_MS));

export async function addServerKey(grant: Grant): Promise<GrantResult> {
  const core = (await loadCore()) as unknown as GrantCore;
  for (let attempt = 1; ; attempt++) {
    try {
      return await signedInAdd(core, grant);
    } catch (e) {
      // A sign-in that the relay did not take: one more, which starts with a read.
      if (attempt === 1 && signInRefused(e)) continue;
      shownText(e); // for the console
      return "not-added";
    }
  }
}

/** One sign-in and what it is for. Throws when the sign-in or a read fails. */
async function signedInAdd(core: GrantCore, grant: Grant): Promise<GrantResult> {
  const serverUrl = getServerUrl();
  const { ownerKey, sessionKey, smartAccount, chainId, dataContract } = grant;
  let token: string | null = null;
  try {
    const signedIn = await signIn({
      serverUrl,
      smartAccount,
      sign: (challenge) => signLogin(challenge, ownerKey, serverUrl),
    });
    if (signedIn.kind !== "session") throw new Error("the relay has no sign-in");
    token = signedIn.token;
    // No `signIn` mark: a refused token then comes back as an error to act on,
    // and does not lock a vault that is open in this app.
    const keys: SessionKeys = {
      bearer: token,
      // Nothing is read or written here that a vault key opens.
      encryptionKey: new Uint8Array(0),
      eoaAddress: ownerAddress(ownerKey),
      walletAddress: smartAccount,
      chainId,
    };
    const named = (await getAccount(keys)).chain_id ?? chainId;
    if (named !== chainId) throw new Error(`the relay names chain ${named}`);

    const state = await readAccountState(core, keys);
    const takes = () => readKeyValid(core, keys, sessionKey, dataContract, now());
    if (state.kind === "upgraded") {
      if (await takes()) return "on-chain";
      // Ended keys do not count: the contract takes them away at the next add.
      if (state.keys.filter((e) => e.validUntil > now()).length >= MAX_KEYS) return "list-full";
    }
    // An agreement to a key only says nothing about an upgrade.
    const needed: Consent = state.kind === "upgraded" ? "key" : "upgrade";
    if (grant.consented !== "upgrade" && grant.consented !== needed) {
      return needed === "key" ? "needs-key-consent" : "needs-consent";
    }

    const until = BigInt(now() + KEY_LIFETIME_SECONDS);
    const add =
      state.kind === "upgraded"
        ? core.encodeAddSessionKey(smartAccount, sessionKey, dataContract, until)
        : core.encodeUpgradeAndAddSessionKey(smartAccount, grant.implementation, sessionKey, dataContract, until);
    const call: AccountCall = { callData: `0x${toHex(add)}` };
    if (state.kind === "new") {
      call.factory = SIMPLE_ACCOUNT_FACTORY;
      call.factoryData = `0x${toHex(core.encodeCreateAccount(keys.eoaAddress))}`;
    }
    if (grant.left?.()) return "not-added";
    // The gas price and the sponsor take a while: the page is asked again.
    const sign = async (hash: string) => {
      if (grant.left?.()) throw new Error("the page was left");
      return core.signUserOp(hash, toHex(ownerKey));
    };
    let failed: unknown = null;
    try {
      await submitCall(call, { keys, chainId, sign });
    } catch (e) {
      if (e instanceof ServiceError && e.detail.includes("session_key_daily_limit")) return "daily-limit";
      // Refused before anything was sent.
      if (signInRefused(e)) throw e;
      // The answer may be all that was lost: the chain decides below.
      failed = e;
    }
    if (failed) shownText(failed); // for the console

    // The chain decides, not the receipt; a node can be a few seconds behind.
    const lastRead = now() + READ_FOR_SECONDS;
    for (let read = 1; read <= (failed ? 2 : READS) && now() <= lastRead; read++) {
      if (await takes().catch(() => false)) return "on-chain";
      if (grant.left?.()) break;
      await pause();
    }
    return "not-added";
  } finally {
    if (token) endSession(serverUrl, token);
  }
}
