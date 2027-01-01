/**
 * L3 — phrase-safety. The single holder of decrypted key material.
 *
 * Passkey-PRF at-rest model (design 2026-06-07 §4): the mnemonic touches RAM
 * only at bootstrap, then is zeroed. The vault + auth + master keys are wrapped
 * under a WebAuthn `prf` secret in IndexedDB. Unlock re-derives the prf secret
 * via a passkey assertion and unwraps. The master key is unwrapped only
 * transiently per write (A.2).
 *
 * INVARIANTS: never log/print/transmit key bytes; best-effort zero on lock.
 */
import {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { DerivedKeys, SessionKeys, TagKeys } from "../lib/types";
import {
  deriveSessionKeys,
  deriveEoaPrivateKey,
  generateRecoveryPhrase,
  bytesToHex,
} from "../lib/crypto";
import { assessPasskeySupport } from "../lib/auth/prf-support";
import { passkeyUserName } from "../lib/auth/passkeyName";
import { enrolPasskey, getPrfSecret, PrfUnsupportedError, type AskPasskey } from "../lib/auth/passkey";
import { wrapKey, unwrapKey, deriveMasterWrapSecret } from "../lib/auth/wrap";
import { runWithMasterKey } from "../lib/auth/master";
import {
  saveVaultRecord,
  loadVaultRecord,
  hasAnyVault,
  clearLocalRecords,
  type VaultRecord,
  assertNoOtherVault,
  refreshVaultRecordTtl,
} from "../lib/vault/idb";
import {
  saveSessionKeys,
  loadSession,
  clearSessionKeys,
  markSessionUsed,
  IDLE_LOCK_MS,
  SESSION_MAX_AGE_SECONDS,
} from "../lib/vault/session-storage";
import { registerSession } from "../lib/api";
import {
  signIn,
  signLogin,
  signInWait,
  endSession,
  endAllSessions,
  onSessionEnded,
  type SignInResult,
} from "../lib/auth/signIn";
import { SESSION_ENDED_COPY } from "../lib/recoveryStatusCopy";
import { b64urlEncode, b64urlDecode } from "../lib/base64url";
import { PageError } from "../lib/pageError";

const SERVER_URL =
  import.meta.env.VITE_SERVER_URL?.replace(/\/$/, "") ?? "https://api.totalreclaw.xyz";
// Single-chain policy: all tiers route to Gnosis mainnet (chain 100).
const DEFAULT_CHAIN_ID = 100;

export type VaultStatus = "loading" | "no-vault" | "locked" | "unlocked";

/**
 * Idle auto-lock (§7): reset on user activity, fires `lock()` after this
 * many ms of inactivity. Not user-configurable in this phase.
 */
export { IDLE_LOCK_MS };

interface CryptoContextValue {
  status: VaultStatus;
  smartAccount: string | null;
  chainId: number | null;
  /** Present only when unlocked. Consumed by the read API (api.ts). */
  keys: SessionKeys | null;
  /** Generate a fresh phrase for the bootstrap backup gate (page-held, transient). */
  generatePhrase: () => string;
  /**
   * Create a vault from a generated/imported phrase: derive → enrol passkey
   * → wrap → persist → unlock. Never stores the phrase anywhere: the written
   * phrase is the only way back on another device.
   */
  bootstrap: (opts: {
    mnemonic: string;
    chainId?: number;
    userName?: string;
    /** Runs each passkey question; a page can ask a refused one again. */
    ask?: AskPasskey;
  }) => Promise<void>;
  /** Why the session ended, for the locked screen. Null after a Lock. */
  endedReason: string | null;
  /** Ends every session of the account, then locks. Signed in only. */
  signOutEverywhere: () => Promise<void>;
  /** Passkey-first unlock: prf assert → unwrap vault → sign in. */
  unlock: () => Promise<void>;
  /** Recovery fallback: re-enter phrase → re-derive (→ optionally re-enrol a passkey here). */
  unlockWithPhrase: (
    mnemonic: string,
    opts?: { reEnrol?: boolean; chainId?: number; userName?: string; ask?: AskPasskey },
  ) => Promise<void>;
  /** A.2: transiently unwrap the master key to sign a UserOp. Throws until A.2. */
  withMasterKey: <T>(fn: (masterPriv: Uint8Array) => Promise<T>) => Promise<T>;
  /** Zero in-RAM keys, sign out; return to the locked screen. */
  lock: () => void;
  /** Remove every local record of this app in this browser (on-chain data untouched). */
  forgetDevice: () => Promise<void>;
}

const CryptoContext = createContext<CryptoContextValue | null>(null);

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** The unlocked session: the vault's keys and what requests carry. */
function sessionKeys(
  signedIn: SignInResult,
  vault: {
    encryptionKey: Uint8Array;
    /** Used on a relay without sign-in only. */
    authKey: Uint8Array | null;
    tagKeys?: TagKeys;
    eoaAddress: string;
    walletAddress: string;
    chainId: number;
  },
): SessionKeys {
  const { encryptionKey, authKey, tagKeys, eoaAddress, walletAddress, chainId } = vault;
  return {
    ...(signedIn.kind === "session"
      ? { bearer: signedIn.token, signIn: { receivedAt: signedIn.receivedAt, expiresIn: signedIn.expiresIn } }
      : { bearer: bytesToHex(authKey!) }),
    ...(tagKeys ? { tagKeys } : {}),
    encryptionKey,
    eoaAddress,
    walletAddress,
    chainId,
  };
}

/** Sign in with the owner key that a phrase just gave. The caller wipes it. */
function signInWith(masterPriv: Uint8Array, keys: DerivedKeys): Promise<SignInResult> {
  return signIn({
    serverUrl: SERVER_URL,
    smartAccount: keys.walletAddress,
    sign: (challenge) => signLogin(challenge, masterPriv, SERVER_URL),
  });
}

/** Zero the vault key and the tag keys. */
function wipeVaultKeys(encryptionKey?: Uint8Array, tagKeys?: TagKeys): void {
  encryptionKey?.fill(0);
  tagKeys?.lshSeed.fill(0);
  tagKeys?.dedupKey.fill(0);
}

/** A set-up that did not finish keeps no session. */
function dropSignIn(signedIn: SignInResult | null): void {
  if (signedIn?.kind === "session") endSession(SERVER_URL, signedIn.token);
}

/** The record fields that hold the search-tag keys, wrapped like the vault key. */
function wrapTagKeys(
  tagKeys: TagKeys | undefined,
  prfSecret: Uint8Array,
): Pick<VaultRecord, "wrapped_lsh_seed" | "wrapped_dedup_key"> {
  if (!tagKeys) return {};
  return {
    wrapped_lsh_seed: wrapKey(tagKeys.lshSeed, prfSecret),
    wrapped_dedup_key: wrapKey(tagKeys.dedupKey, prfSecret),
  };
}

function unwrapTagKeys(rec: VaultRecord, prfSecret: Uint8Array): TagKeys | undefined {
  if (!rec.wrapped_lsh_seed || !rec.wrapped_dedup_key) return undefined;
  return {
    lshSeed: unwrapKey(rec.wrapped_lsh_seed, prfSecret),
    dedupKey: unwrapKey(rec.wrapped_dedup_key, prfSecret),
  };
}

export function CryptoProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<VaultStatus>("loading");
  const [keys, setKeysState] = useState<SessionKeys | null>(null);
  const [smartAccount, setSmartAccount] = useState<string | null>(null);
  const [chainId, setChainId] = useState<number | null>(null);
  const [endedReason, setEndedReason] = useState<string | null>(null);
  // Credential id of this device's passkey — used to scope re-assertions (A.2).
  const credIdRef = useRef<Uint8Array | null>(null);
  // When the open session was unlocked (ms): its 8 hours count from here.
  const unlockedAtRef = useRef(0);
  const queryClient = useQueryClient();

  const enterUnlocked = useCallback(
    (sk: SessionKeys, sa: string, cid: number) => {
      setKeysState(sk);
      setSmartAccount(sa);
      setChainId(cid);
      setStatus("unlocked");
      setEndedReason(null);
      unlockedAtRef.current = Date.now();
      saveSessionKeys(sk);
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      // Stage A (#440): a same-tab refresh restores straight from
      // sessionStorage — no passkey re-prompt. Falls through to the normal
      // locked/no-vault check when absent or malformed.
      const loaded = loadSession();
      if (loaded && "keys" in loaded) {
        // Not enterUnlocked: saving again would restart the 8 hours.
        unlockedAtRef.current = loaded.unlockedAt * 1000;
        setKeysState(loaded.keys);
        setSmartAccount(loaded.keys.walletAddress);
        setChainId(loaded.keys.chainId);
        setStatus("unlocked");
        return;
      }
      if (loaded) {
        if (loaded.token) endSession(SERVER_URL, loaded.token);
        setEndedReason(SESSION_ENDED_COPY[loaded.ended]);
      }
      const present = await hasAnyVault();
      if (cancelled) return;
      setStatus(present ? "locked" : "no-vault");
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const generatePhrase = useCallback(() => generateRecoveryPhrase(), []);

  const bootstrap = useCallback<CryptoContextValue["bootstrap"]>(
    async ({ mnemonic, chainId: cid = DEFAULT_CHAIN_ID, userName, ask = (question) => question() }) => {
      // Same pre-gate as BootstrapPage (support matrix §5.2): refuse only on a
      // definitive "no PRF"; an advisory is the user's call. PRF is confirmed
      // authoritatively in enrolPasskey.
      if ((await assessPasskeySupport()) === "blocked") throw new PrfUnsupportedError();

      const sk = await deriveSessionKeys(mnemonic, SERVER_URL, cid);
      let masterPriv: Uint8Array | null = null;
      let prfSecret: Uint8Array | null = null;
      let masterWrapSecret: Uint8Array | null = null;
      let signedIn: SignInResult | null = null;
      let done = false;
      try {
        await assertNoOtherVault(sk.walletAddress);
        const waiting = signInWait();
        if (waiting) throw waiting;
        masterPriv = await deriveEoaPrivateKey(mnemonic); // validated 32 bytes

        // The passkey prompt comes before the sign-in requests: a browser
        // (Safari) may want it close to the click.
        const userId = crypto.getRandomValues(new Uint8Array(16));
        const { credentialId } = await ask(() =>
          enrolPasskey({ userId, userName: userName ?? passkeyUserName(sk.walletAddress) }),
        );
        prfSecret = (await ask(() => getPrfSecret({ credentialId }))).prfSecret;
        masterWrapSecret = deriveMasterWrapSecret(prfSecret);

        // Sign in (or register) BEFORE any local persistence so a relay failure
        // leaves no half-built vault (idempotent on retry).
        signedIn = await signInWith(masterPriv, sk);
        if (signedIn.kind === "legacy") await registerSession(sk);

        await assertNoOtherVault(sk.walletAddress); // again: another tab may have stored one
        await saveVaultRecord({
          v: 1,
          smart_account: sk.walletAddress,
          chain_id: cid,
          credential_id: b64urlEncode(credentialId),
          wrapped_vault_key: wrapKey(sk.encryptionKey, prfSecret),
          wrapped_auth_key: wrapKey(sk.authKey, prfSecret),
          ...wrapTagKeys(sk.tagKeys, prfSecret),
          wrapped_master_key: wrapKey(masterPriv, masterWrapSecret),
          created_at: nowSeconds(),
        });
        credIdRef.current = credentialId;

        // The session carries no mnemonic (see SessionKeys) — safe to hold unlocked.
        enterUnlocked(sessionKeys(signedIn, sk), sk.walletAddress, cid);
        done = true;
      } finally {
        if (!done) {
          dropSignIn(signedIn);
          wipeVaultKeys(sk.encryptionKey, sk.tagKeys);
        }
        // Best-effort zero of every transient secret, even on error.
        sk.authKey.fill(0);
        masterPriv?.fill(0);
        prfSecret?.fill(0);
        masterWrapSecret?.fill(0);
      }
    },
    [enterUnlocked],
  );

  const unlock = useCallback<CryptoContextValue["unlock"]>(async () => {
    // Before the prompt: a passkey step that cannot sign in is wasted.
    const waiting = signInWait();
    if (waiting) throw waiting;
    const rec = await loadVaultRecord();
    if (!rec) throw new PageError("No vault on this device. Restore with your recovery phrase.");
    const credId = b64urlDecode(rec.credential_id);
    const { prfSecret } = await getPrfSecret({ credentialId: credId });
    let sk: SessionKeys;
    let signedIn: SignInResult | null = null;
    let authKey: Uint8Array | null = null;
    let vaultKey: Uint8Array | undefined;
    let tagKeys: TagKeys | undefined;
    let done = false;
    try {
      try {
        vaultKey = unwrapKey(rec.wrapped_vault_key, prfSecret);
        tagKeys = unwrapTagKeys(rec, prfSecret);
      } catch {
        // AEAD failure (wrong/foreign record, tamper) — nudge to recovery.
        throw new PageError("Couldn’t unlock on this device. Try your recovery phrase.");
      }
      // The same passkey step signs in: the owner key is unwrapped for the
      // signature only, and wiped.
      signedIn = await signIn({
        serverUrl: SERVER_URL,
        smartAccount: rec.smart_account,
        sign: (challenge) =>
          runWithMasterKey(rec.wrapped_master_key, prfSecret, async (masterPriv) =>
            signLogin(challenge, masterPriv, SERVER_URL),
          ),
      });
      if (signedIn.kind === "legacy") {
        authKey = unwrapKey(rec.wrapped_auth_key, prfSecret);
        // Idempotent: ensures the relay user row exists (cheap; needed on fresh relay state).
        await registerSession({ authKey }).catch(() => {});
      }
      sk = sessionKeys(signedIn, {
        encryptionKey: vaultKey,
        authKey,
        tagKeys,
        eoaAddress: "",
        walletAddress: rec.smart_account,
        chainId: rec.chain_id,
      });
      done = true;
    } finally {
      if (!done) wipeVaultKeys(vaultKey, tagKeys);
      prfSecret.fill(0);
      authKey?.fill(0);
    }
    credIdRef.current = credId;
    // Sliding TTL (#440): a successful unlock re-news created_at so an active
    // vault never ages out. Best-effort — a write failure must not block unlock
    // (the worst case is the record eventually expiring into re-bootstrap).
    await refreshVaultRecordTtl(rec).catch(() => {});
    enterUnlocked(sk, rec.smart_account, rec.chain_id);
  }, [enterUnlocked]);

  const unlockWithPhrase = useCallback<CryptoContextValue["unlockWithPhrase"]>(
    async (mnemonic, opts) => {
      const cid = opts?.chainId ?? DEFAULT_CHAIN_ID;
      const ask: AskPasskey = opts?.ask ?? ((question) => question());
      const sk = await deriveSessionKeys(mnemonic, SERVER_URL, cid);
      let masterPriv: Uint8Array | null = null;
      let prfSecret: Uint8Array | null = null;
      let masterWrapSecret: Uint8Array | null = null;
      let credentialId: Uint8Array | null = null;
      let signedIn: SignInResult | null = null;
      let done = false;
      try {
        await assertNoOtherVault(sk.walletAddress);
        const waiting = signInWait();
        if (waiting) throw waiting;
        masterPriv = await deriveEoaPrivateKey(mnemonic);

        // As in bootstrap: the passkey prompt first, then the sign-in.
        if (opts?.reEnrol) {
          if ((await assessPasskeySupport()) === "blocked") throw new PrfUnsupportedError();
          const userId = crypto.getRandomValues(new Uint8Array(16));
          const made = await ask(() =>
            enrolPasskey({ userId, userName: opts?.userName ?? passkeyUserName(sk.walletAddress) }),
          );
          credentialId = made.credentialId;
          prfSecret = (await ask(() => getPrfSecret({ credentialId: made.credentialId }))).prfSecret;
          masterWrapSecret = deriveMasterWrapSecret(prfSecret);
        }

        signedIn = await signInWith(masterPriv, sk);
        if (signedIn.kind === "legacy") await registerSession(sk);

        if (credentialId && prfSecret && masterWrapSecret) {
          await assertNoOtherVault(sk.walletAddress); // again: another tab may have stored one
          await saveVaultRecord({
            v: 1,
            smart_account: sk.walletAddress,
            chain_id: cid,
            credential_id: b64urlEncode(credentialId),
            wrapped_vault_key: wrapKey(sk.encryptionKey, prfSecret),
            wrapped_auth_key: wrapKey(sk.authKey, prfSecret),
            ...wrapTagKeys(sk.tagKeys, prfSecret),
            wrapped_master_key: wrapKey(masterPriv, masterWrapSecret),
            created_at: nowSeconds(),
          });
          credIdRef.current = credentialId;
        }

        enterUnlocked(sessionKeys(signedIn, sk), sk.walletAddress, cid);
        done = true;
      } finally {
        if (!done) {
          dropSignIn(signedIn);
          wipeVaultKeys(sk.encryptionKey, sk.tagKeys);
        }
        sk.authKey.fill(0);
        masterPriv?.fill(0);
        prfSecret?.fill(0);
        masterWrapSecret?.fill(0);
      }
    },
    [enterUnlocked],
  );

  const withMasterKey = useCallback<CryptoContextValue["withMasterKey"]>(async (fn) => {
    // A.2: transiently unwrap the master wallet key to sign one UserOp, then
    // zero. Reuses the exact primitives unlock() uses — a fresh PRF assertion
    // (biometric/PIN) per call, unwrap `wrapped_master_key`, run the signer,
    // zero the key + PRF secret. The mnemonic is never involved (A.1 preserved);
    // the master key is NEVER derived from the seed here.
    // Fail closed: without a known open vault there is no record to pick, and
    // "the first one on the device" could be another vault's key.
    if (!keys || !smartAccount) throw new PageError("Unlock your vault first.");
    const rec = await loadVaultRecord(smartAccount);
    if (!rec) {
      throw new PageError("No vault on this device. Restore with your recovery phrase.");
    }
    const credId = credIdRef.current ?? b64urlDecode(rec.credential_id);
    const { prfSecret } = await getPrfSecret({ credentialId: credId });
    try {
      credIdRef.current = credId;
      const result = await runWithMasterKey(rec.wrapped_master_key, prfSecret, fn);
      // #440 sliding TTL: this path is also a successful passkey unlock (fresh
      // PRF assertion per call), and it's the only unlock a long-lived tab
      // restored from sessionStorage ever performs — without the refresh here
      // an active curator's record could age out mid-session. Best-effort,
      // mirroring unlock().
      refreshVaultRecordTtl(rec).catch(() => {});
      return result;
    } finally {
      prfSecret.fill(0);
    }
  }, [keys, smartAccount]);

  /** Back to the locked screen, with why if the session ended by itself. */
  const close = useCallback((why: string | null) => {
    wipeVaultKeys(keys?.encryptionKey, keys?.tagKeys);
    credIdRef.current?.fill(0);
    credIdRef.current = null;
    setKeysState(null);
    clearSessionKeys();
    // Drop decrypted plaintext (VaultItem[]) from the react-query cache.
    queryClient.clear();
    setStatus("locked");
    setEndedReason(why);
  }, [keys, queryClient]);

  /** Lock and end the session at the relay. */
  const signOut = useCallback(
    (why: string | null) => {
      if (keys?.signIn) endSession(SERVER_URL, keys.bearer);
      close(why);
    },
    [keys, close],
  );

  const lock = useCallback(() => signOut(null), [signOut]);

  // A request that the relay no longer takes: there is no owner key here to
  // sign in again with. Only the credential in use counts.
  useEffect(() => {
    if (!keys) return;
    return onSessionEnded((token, why) => {
      if (token === keys.bearer) close(SESSION_ENDED_COPY[why]);
    });
  }, [keys, close]);

  const signOutEverywhere = useCallback(async () => {
    if (!keys?.signIn) return;
    const result = await endAllSessions(SERVER_URL, keys.bearer);
    // "dead": the listener has locked already, with its own reason. A relay
    // without sign-in: lock, so that the next unlock takes the auth key.
    if (result === "ended") close(SESSION_ENDED_COPY.everywhere);
    if (result === "no-sign-in") close(SESSION_ENDED_COPY.noSignIn);
  }, [keys, close]);

  const forgetDevice = useCallback<CryptoContextValue["forgetDevice"]>(async () => {
    // First, so a failure leaves the state as it was instead of claiming success.
    await clearLocalRecords();
    lock();
    setSmartAccount(null);
    setChainId(null);
    setStatus("no-vault");
  }, [lock]);

  // Idle auto-lock (§7): 30 minutes without use, 8 hours in all, firing the
  // existing sign-out — which zeroes keys, clears sessionStorage, and calls
  // queryClient.clear() (drops decrypted plaintext from the query cache).
  // A timer does not run while the computer sleeps, so both limits are read
  // from the clock: when the timer fires, and at pointerdown/keydown/
  // visibilitychange-to-visible before these count as a use.
  // Only armed while unlocked; torn down otherwise so a locked/no-vault tab
  // never runs a timer with nothing to lock.
  useEffect(() => {
    if (status !== "unlocked") return;
    let timer: ReturnType<typeof setTimeout>;
    let usedAt = Date.now();
    const end = () => unlockedAtRef.current + SESSION_MAX_AGE_SECONDS * 1000;
    const lockIfOver = () => {
      const now = Date.now();
      const why = now >= end() ? "max-age" : now - usedAt >= IDLE_LOCK_MS ? "idle" : null;
      if (why) signOut(SESSION_ENDED_COPY[why]);
      return why !== null;
    };
    const arm = () => {
      clearTimeout(timer);
      // At most a minute ahead: after a sleep, a tab that stays in view hears
      // no event until the first click or key.
      const left = Math.min(usedAt + IDLE_LOCK_MS, end()) - Date.now();
      timer = setTimeout(() => {
        if (!lockIfOver()) arm();
      }, Math.min(left, 60_000));
    };
    const use = () => {
      if (lockIfOver()) return;
      usedAt = Date.now();
      markSessionUsed();
      arm();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") use();
    };
    use();
    window.addEventListener("pointerdown", use);
    window.addEventListener("keydown", use);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", use);
      window.removeEventListener("keydown", use);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, signOut]);

  return (
    <CryptoContext.Provider
      value={{
        status,
        smartAccount,
        chainId,
        keys,
        endedReason,
        signOutEverywhere,
        generatePhrase,
        bootstrap,
        unlock,
        unlockWithPhrase,
        withMasterKey,
        lock,
        forgetDevice,
      }}
    >
      {children}
    </CryptoContext.Provider>
  );
}

export function useCrypto(): CryptoContextValue {
  const ctx = useContext(CryptoContext);
  if (!ctx) throw new Error("useCrypto must be used within CryptoProvider");
  return ctx;
}

export function useRequiredKeys(): SessionKeys {
  const { keys } = useCrypto();
  if (!keys) throw new Error("Not authenticated");
  return keys;
}
