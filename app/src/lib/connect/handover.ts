/**
 * L3 — phrase-safety. Where the bundle comes from: the vault saved on this
 * device (one passkey step, no phrase) or a typed phrase. Nothing is written
 * to the device. Key buffers are zeroed here; the bundle and the auth key go
 * to the caller, which passes them to `hand`.
 */
import { getServerUrl, hasAnyMemory, registerSession } from "../api";
import { getPrfSecret } from "../auth/passkey";
import { assessPasskeySupport } from "../auth/prf-support";
import { endSession, signIn, signLogin, type SignInResult } from "../auth/signIn";
import { runWithMasterKey } from "../auth/master";
import { unwrapKey } from "../auth/wrap";
import { b64urlDecode } from "../base64url";
import { deriveEoaPrivateKey, deriveSessionKeys } from "../crypto";
import { PageError } from "../pageError";
import { loadVaultRecord, refreshVaultRecordTtl, type VaultRecord } from "../vault/idb";
import { loadCore } from "../wasm";
import { bundleFromKeys, bundleFromPhrase } from "./bundle";
import { toHex } from "./bytes";
import { mayReceiveOwnerKey } from "./config";
import {
  sendAdmission,
  sendBundle,
  signAdmission,
  type Admission,
  type SendFailure,
  type SendOutcome,
} from "./send";
import { CANNOT_UNLOCK } from "./texts";
import type { VerifiedEnclave } from "./types";

const REGISTER_WAIT_MS = 5_000;

export interface Handover {
  bundle: Uint8Array;
  authKey: Uint8Array;
  /** The account the bundle is for. */
  smartAccount: string;
  /** What the first call sends: signed while the owner key was here. */
  admission: Admission;
  /** The relay knows the account, and the auth key is gone. */
  registered?: boolean;
}

export interface SavedVault {
  record: VaultRecord;
  /** True when one passkey step can give every key of a bundle. */
  usable: boolean;
}

/** The vault saved on this device, if a live one is there. */
export async function savedVault(): Promise<SavedVault | null> {
  const record = await loadVaultRecord();
  if (!record) return null;
  const hasAllKeys = !!record.wrapped_lsh_seed && !!record.wrapped_dedup_key;
  return { record, usable: hasAllKeys && (await assessPasskeySupport()) !== "blocked" };
}

export async function fromSavedVault(record: VaultRecord, enclave: VerifiedEnclave): Promise<Handover> {
  const { prfSecret } = await getPrfSecret({ credentialId: b64urlDecode(record.credential_id) });
  const opened: Uint8Array[] = [];
  const open = (wrapped: VaultRecord["wrapped_vault_key"]) => {
    const key = unwrapKey(wrapped, prfSecret);
    opened.push(key);
    return key;
  };
  let authKey: Uint8Array | undefined;
  let smartAccount = "";
  let admission: Admission | undefined;
  let done = false;
  try {
    let bundle: Uint8Array;
    try {
      const encryptionKey = open(record.wrapped_vault_key);
      const dedupKey = open(record.wrapped_dedup_key!);
      const lshSeed = open(record.wrapped_lsh_seed!);
      const auth = unwrapKey(record.wrapped_auth_key, prfSecret);
      authKey = auth;
      bundle = await runWithMasterKey(record.wrapped_master_key, prfSecret, async (ownerKey) => {
        // The record's own account field is not used: the key says which it is.
        admission = signAdmission(ownerKey, enclave);
        smartAccount = await accountOf(admission.owner);
        return bundleFromKeys({
          encryptionKey,
          dedupKey,
          authKey: auth,
          lshSeed,
          ownerKey,
          smartAccount,
          chainId: record.chain_id,
        });
      });
    } catch (e) {
      console.error("TotalReclaw: the saved vault did not open:", String(e).slice(0, 200));
      throw new PageError(CANNOT_UNLOCK);
    }
    // A used vault does not age out. Best effort.
    await refreshVaultRecordTtl(record).catch(() => {});
    done = true;
    return { bundle, authKey: authKey!, smartAccount, admission: admission! };
  } finally {
    prfSecret.fill(0);
    for (const key of opened) key.fill(0);
    if (!done) authKey?.fill(0);
  }
}

/**
 * The account of an owner address, computed here (core, the factory's CREATE2
 * rule). The list of accounts must not rest on anybody's answer.
 */
const accountOf = async (owner: string): Promise<string> => (await loadCore()).smartAccountAddress(owner).toLowerCase();

/** The keys of a phrase, with the account computed here. */
async function keysOf(phrase: string, chainId: number) {
  const keys = await deriveSessionKeys(phrase, getServerUrl(), chainId);
  return { ...keys, walletAddress: await accountOf(keys.eoaAddress) };
}

function wipe(keys: Awaited<ReturnType<typeof deriveSessionKeys>>): void {
  keys.authKey.fill(0);
  keys.encryptionKey.fill(0);
  keys.tagKeys?.lshSeed.fill(0);
  keys.tagKeys?.dedupKey.fill(0);
}

/** For a phrase this page has just made: its vault is empty, so nothing is counted. */
export async function fromNewPhrase(phrase: string, chainId: number, enclave: VerifiedEnclave): Promise<Handover> {
  const keys = await keysOf(phrase, chainId);
  let ownerKey: Uint8Array | undefined;
  try {
    ownerKey = await deriveEoaPrivateKey(phrase);
    const admission = signAdmission(ownerKey, enclave);
    const bundle = await bundleFromPhrase(phrase, keys.walletAddress, chainId);
    return { bundle, authKey: keys.authKey.slice(), smartAccount: keys.walletAddress, admission };
  } finally {
    ownerKey?.fill(0);
    wipe(keys);
  }
}

export interface FromPhrase extends Handover {
  hasMemories: boolean;
}

/**
 * `phrase` must be normalized already. Signs in only to see whether the vault
 * holds a memory, so that a mistyped but valid phrase does not go unnoticed,
 * and signs out again.
 */
export async function fromPhrase(phrase: string, chainId: number, enclave: VerifiedEnclave): Promise<FromPhrase> {
  const serverUrl = getServerUrl();
  const keys = await keysOf(phrase, chainId);
  let ownerKey: Uint8Array | undefined;
  let signedIn: SignInResult | undefined;
  try {
    const owner = await deriveEoaPrivateKey(phrase);
    ownerKey = owner;
    const admission = signAdmission(owner, enclave);
    signedIn = await signIn({
      serverUrl,
      smartAccount: keys.walletAddress,
      sign: (challenge) => signLogin(challenge, owner, serverUrl),
    });
    if (signedIn.kind === "legacy") await registerSession(keys);
    const hasMemories = await hasAnyMemory({
      ...(signedIn.kind === "session"
        ? { bearer: signedIn.token, signIn: { receivedAt: signedIn.receivedAt, expiresIn: signedIn.expiresIn } }
        : { bearer: toHex(keys.authKey) }),
      encryptionKey: keys.encryptionKey,
      eoaAddress: keys.eoaAddress,
      walletAddress: keys.walletAddress,
      chainId,
    });
    const bundle = await bundleFromPhrase(phrase, keys.walletAddress, chainId);
    return { bundle, authKey: keys.authKey.slice(), smartAccount: keys.walletAddress, admission, hasMemories };
  } finally {
    if (signedIn?.kind === "session") endSession(serverUrl, signedIn.token);
    ownerKey?.fill(0);
    wipe(keys);
  }
}

/** Zero what a handover holds, when it is not sent after all. */
export function drop(handover: Handover): void {
  handover.bundle.fill(0);
  handover.authKey.fill(0);
}

/** True when the session takes another try with the same handover. */
const waitsForCode = (failure: SendFailure, invitation: string | undefined): boolean =>
  failure === "invitation-needed" ||
  failure === "invitation-refused" ||
  failure === "not-a-code" ||
  (failure === "unreachable" && invitation !== undefined);

/** Tell the relay the account, once, best effort: the server's first request needs it. */
async function register(handover: Handover): Promise<void> {
  if (handover.registered) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      registerSession(handover).catch(() => {}),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, REGISTER_WAIT_MS))),
    ]);
  } finally {
    clearTimeout(timer);
    handover.authKey.fill(0);
    handover.registered = true;
  }
}

export type HandOutcome = SendOutcome & {
  /** The server waits for an invitation code: the same handover goes again with it. */
  waits?: boolean;
  /** The keys were on their way, so a server without an answer may have them. */
  keysSent?: boolean;
};

/**
 * Ask the server whether this account may come, register it with the relay and
 * send the bundle, in this order. CONSUMES the handover, except while the
 * server waits for an invitation code (`waits`). An account that is not in
 * `ownerKeyAccounts` is refused before any request. `left` says that the page
 * is gone: then no keys are sent.
 */
export async function hand(
  enclave: VerifiedEnclave,
  handover: Handover,
  ownerKeyAccounts: readonly string[] | null,
  invitation?: string,
  left: () => boolean = () => false,
): Promise<HandOutcome> {
  if (!mayReceiveOwnerKey(ownerKeyAccounts, handover.smartAccount)) {
    drop(handover);
    return { ok: false, failure: "not-a-test-account" };
  }
  let waits = false;
  try {
    const admitted = await sendAdmission(enclave, handover.admission, invitation);
    if (!admitted.ok) {
      waits = waitsForCode(admitted.failure, invitation);
      return { ...admitted, waits };
    }
    await register(handover);
    // The last moment before the keys leave.
    if (left()) return { ok: false, failure: "left" };
    const outcome = await sendBundle(enclave, handover.bundle.slice());
    waits = !outcome.ok && waitsForCode(outcome.failure, invitation);
    return { ...outcome, waits, keysSent: true };
  } finally {
    if (!waits) drop(handover);
  }
}
