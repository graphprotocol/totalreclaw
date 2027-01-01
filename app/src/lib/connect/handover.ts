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
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";
import { b64urlDecode } from "../base64url";
import { deriveEoaPrivateKey, deriveSessionKeys } from "../crypto";
import { PageError } from "../pageError";
import { loadVaultRecord, refreshVaultRecordTtl, type VaultRecord } from "../vault/idb";
import { loadCore } from "../wasm";
import { bundleFromKeys, bundleFromPhrase } from "./bundle";
import { toHex } from "./bytes";
import { mayReceiveOwnerKey } from "./config";
import { sendBundle, type SendOutcome } from "./send";
import { CANNOT_UNLOCK } from "./texts";
import type { VerifiedEnclave } from "./types";

const REGISTER_WAIT_MS = 5_000;

export interface Handover {
  bundle: Uint8Array;
  authKey: Uint8Array;
  /** The account the bundle is for. */
  smartAccount: string;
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

export async function fromSavedVault(record: VaultRecord): Promise<Handover> {
  const { prfSecret } = await getPrfSecret({ credentialId: b64urlDecode(record.credential_id) });
  const opened: Uint8Array[] = [];
  const open = (wrapped: VaultRecord["wrapped_vault_key"]) => {
    const key = unwrapKey(wrapped, prfSecret);
    opened.push(key);
    return key;
  };
  let authKey: Uint8Array | undefined;
  let smartAccount = "";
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
        smartAccount = await accountOf(ownerOf(ownerKey));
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
    return { bundle, authKey: authKey!, smartAccount };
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

const ownerOf = (ownerKey: Uint8Array): string =>
  `0x${toHex(keccak_256(secp256k1.getPublicKey(ownerKey, false).slice(1)).slice(-20))}`;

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
export async function fromNewPhrase(phrase: string, chainId: number): Promise<Handover> {
  const keys = await keysOf(phrase, chainId);
  try {
    const bundle = await bundleFromPhrase(phrase, keys.walletAddress, chainId);
    return { bundle, authKey: keys.authKey.slice(), smartAccount: keys.walletAddress };
  } finally {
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
export async function fromPhrase(phrase: string, chainId: number): Promise<FromPhrase> {
  const serverUrl = getServerUrl();
  const keys = await keysOf(phrase, chainId);
  let ownerKey: Uint8Array | undefined;
  let signedIn: SignInResult | undefined;
  try {
    const owner = await deriveEoaPrivateKey(phrase);
    ownerKey = owner;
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
    return { bundle, authKey: keys.authKey.slice(), smartAccount: keys.walletAddress, hasMemories };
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

/** True when the server wants an invitation code: the same handover is sent again with it. */
const waitsForCode = (outcome: SendOutcome, invitation: string | undefined): boolean =>
  !outcome.ok &&
  (outcome.failure === "invitation-needed" ||
    outcome.failure === "invitation-refused" ||
    outcome.failure === "not-a-code" ||
    (outcome.failure === "unreachable" && invitation !== undefined));

/**
 * Register the account with the relay (once, best effort: the server's first
 * request needs it) and send the bundle. CONSUMES the handover, except while
 * the server waits for an invitation code (`waits`). An account that is
 * not in `ownerKeyAccounts` is refused before any request.
 */
export async function hand(
  enclave: VerifiedEnclave,
  handover: Handover,
  ownerKeyAccounts: readonly string[] | null,
  invitation?: string,
): Promise<SendOutcome & { waits?: boolean }> {
  if (!mayReceiveOwnerKey(ownerKeyAccounts, handover.smartAccount)) {
    drop(handover);
    return { ok: false, failure: "not-a-test-account" };
  }
  // A send with a code follows one without: the account is registered already.
  if (invitation === undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        registerSession(handover).catch(() => {}),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, REGISTER_WAIT_MS))),
      ]);
    } finally {
      clearTimeout(timer);
      handover.authKey.fill(0);
    }
  }
  let waits = false;
  try {
    const outcome = await sendBundle(enclave, handover.bundle.slice(), invitation);
    waits = waitsForCode(outcome, invitation);
    return { ...outcome, waits };
  } finally {
    if (!waits) handover.bundle.fill(0);
  }
}
