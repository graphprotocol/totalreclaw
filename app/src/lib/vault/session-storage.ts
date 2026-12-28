/**
 * Stage A (#440) — sessionStorage persistence for the unlocked vault session.
 *
 * Kills the "refresh forces a passkey re-auth" annoyance by surviving a
 * same-tab reload. Cleared automatically on tab close (sessionStorage
 * semantics) or explicitly on lock/forget-device.
 *
 * PHRASE-SAFETY: this persists exactly the `SessionKeys` shape CryptoContext
 * already holds unlocked in RAM — the derived vault key (`encryptionKey`),
 * the search-tag keys and the relay credential, plus public routing metadata.
 * The credential is the sign-in token; the auth key is stored only when the
 * relay has no sign-in, because a reload then needs it. It NEVER
 * touches the mnemonic; `SessionKeys` structurally cannot carry one (see
 * lib/types.ts). Origin-readable, tab-lifetime exposure is the deliberate
 * Stage A tradeoff.
 *
 * Current model (Stage A + Stage B, both shipped — see
 * spa-passkey-unlock.md §7): this module is the RAM-speed resume path for a
 * same-tab reload (Stage A). The passkey-wrapped, TTL'd persistence that
 * survives a tab close lives separately in `lib/vault/idb.ts` (`VaultRecord`,
 * `VAULT_RECORD_TTL_SECONDS` — Stage B). The two are complementary, not
 * sequential: idb.ts is what a `locked` boot re-derives from after a
 * passkey assertion; this file is what skips that assertion entirely within
 * one tab's lifetime. (Previously this comment said Stage B was deferred —
 * it shipped; this text describes the model as it actually stands, per G-7
 * of the same spec.)
 *
 * The two limits of a session (§7) are 30 minutes without use and 8 hours in
 * all. CryptoContext holds them in an open tab; `loadSession()` holds them at a
 * reload.
 *
 * Absolute session max-age (§7): `unlocked_at` is stamped once, at the
 * moment of a real passkey assertion (`saveSessionKeys` is only called from
 * `enterUnlocked`, never on a mere same-tab restore), and is NOT bumped by
 * a refresh. `loadSession()` itself enforces `SESSION_MAX_AGE_SECONDS` —
 * a session older than that reads as over, forcing a fresh assertion on
 * next boot. This bounds a tab kept "active" by background activity well
 * past a human forgetting about it.
 */
import type { SessionKeys } from "../types";

const STORAGE_KEY = "totalreclaw-spa:session:v2";
/** Held the auth key. Dropped on sight; that tab unlocks once more. */
const OLD_STORAGE_KEY = "totalreclaw-spa:session:v1";
const KEY_LEN = 32;

/**
 * Absolute session max-age (§7): independent of the idle timer — this
 * bounds total session lifetime even under constant activity. Not
 * user-configurable in this phase; the trade (convenience vs. an unattended
 * tab staying unlocked) is recorded here rather than left implicit.
 */
export const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // 8 hours

/** Idle auto-lock (§7): this long without a use ends the session. */
export const IDLE_LOCK_MS = 30 * 60 * 1000; // 30 minutes

interface StoredSession {
  v: 2;
  /** Signed in: the token, when it came (Unix seconds) and its lifetime. */
  access_token?: string;
  token_received_at?: number;
  expires_in?: number;
  /** A relay without sign-in only. */
  auth_key?: string;
  encryptionKey: string; // base64
  eoaAddress: string;
  walletAddress: string;
  chainId: number;
  lshSeed?: string; // base64
  dedupKey?: string; // base64
  /** Unix seconds — set once per real passkey assertion, not on refresh. */
  unlocked_at: number;
  /** Unix seconds of the last use. */
  used_at: number;
}

export type LoadedSession =
  | { keys: SessionKeys; unlockedAt: number }
  /** There was a session and it is over. `token` is to be ended at the relay. */
  | { ended: "max-age" | "idle" | "expired" | "updated"; token?: string }
  | null;

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Persist the unlocked session so a refresh in this tab can skip the
 * passkey. Called ONLY from `enterUnlocked()` — i.e. once per real passkey
 * assertion (bootstrap, unlock, phrase recovery) —
 * so `unlocked_at` anchors the 8h absolute-max-age window to that assertion,
 * not to any later same-tab restore.
 */
export function saveSessionKeys(keys: SessionKeys): void {
  const rec: StoredSession = {
    v: 2,
    ...(keys.signIn
      ? { access_token: keys.bearer, token_received_at: keys.signIn.receivedAt, expires_in: keys.signIn.expiresIn }
      : { auth_key: keys.bearer }),
    encryptionKey: bytesToB64(keys.encryptionKey),
    eoaAddress: keys.eoaAddress,
    walletAddress: keys.walletAddress,
    chainId: keys.chainId,
    unlocked_at: nowSeconds(),
    used_at: nowSeconds(),
    ...(keys.tagKeys
      ? { lshSeed: bytesToB64(keys.tagKeys.lshSeed), dedupKey: bytesToB64(keys.tagKeys.dedupKey) }
      : {}),
  };
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(rec));
  } catch {
    // Storage unavailable/full (private browsing, quota) — non-fatal, the
    // next load just falls back to the normal passkey unlock.
  }
}

/** Note a use, so that a reload counts the 30 minutes from it. */
export function markSessionUsed(): void {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const rec = JSON.parse(raw) as StoredSession;
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...rec, used_at: nowSeconds() }));
  } catch {
    // As in saveSessionKeys: without storage there is nothing to restore.
  }
}

/**
 * The session of this tab: restored, over (and why), or none. Malformed or
 * corrupt records read as none.
 */
export function loadSession(): LoadedSession {
  try {
    if (sessionStorage.getItem(OLD_STORAGE_KEY) !== null) {
      // Both can be there, after the app went back a version and forward again.
      const current = sessionStorage.getItem(STORAGE_KEY);
      clearSessionKeys();
      const token: unknown = current ? (JSON.parse(current) as Partial<StoredSession>).access_token : undefined;
      return typeof token === "string" ? { ended: "updated", token } : { ended: "updated" };
    }
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const rec = JSON.parse(raw) as Partial<StoredSession>;
    const signedIn = typeof rec.access_token === "string";
    const bearer = signedIn ? rec.access_token : rec.auth_key;
    if (
      rec.v !== 2 ||
      typeof bearer !== "string" ||
      (signedIn && (typeof rec.token_received_at !== "number" || typeof rec.expires_in !== "number")) ||
      typeof rec.encryptionKey !== "string" ||
      typeof rec.walletAddress !== "string" ||
      typeof rec.chainId !== "number" ||
      typeof rec.unlocked_at !== "number" ||
      typeof rec.used_at !== "number"
    ) {
      return null;
    }
    const over =
      nowSeconds() - rec.unlocked_at > SESSION_MAX_AGE_SECONDS
        ? "max-age"
        : nowSeconds() - rec.used_at > IDLE_LOCK_MS / 1000
          ? "idle"
          : signedIn && nowSeconds() - rec.token_received_at! >= rec.expires_in!
          ? "expired"
          : null;
    if (over) {
      sessionStorage.removeItem(STORAGE_KEY);
      // A token past its lifetime needs no sign-out.
      return over !== "expired" && signedIn ? { ended: over, token: bearer } : { ended: over };
    }
    const encryptionKey = b64ToBytes(rec.encryptionKey);
    if (encryptionKey.length !== KEY_LEN) return null;
    let tagKeys: SessionKeys["tagKeys"];
    if (typeof rec.lshSeed === "string" && typeof rec.dedupKey === "string") {
      const lshSeed = b64ToBytes(rec.lshSeed);
      const dedupKey = b64ToBytes(rec.dedupKey);
      if (lshSeed.length !== KEY_LEN || dedupKey.length !== KEY_LEN) return null;
      tagKeys = { lshSeed, dedupKey };
    }
    return {
      unlockedAt: rec.unlocked_at,
      keys: {
        bearer,
        ...(signedIn
          ? { signIn: { receivedAt: rec.token_received_at!, expiresIn: rec.expires_in! } }
          : {}),
        encryptionKey,
        ...(tagKeys ? { tagKeys } : {}),
        eoaAddress: rec.eoaAddress ?? "",
        walletAddress: rec.walletAddress,
        chainId: rec.chainId,
      },
    };
  } catch {
    // Storage unavailable, malformed JSON or bad base64 — never crash the app
    // over a stale record.
    return null;
  }
}

/** Drop the persisted session (lock / forget-device). */
export function clearSessionKeys(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    sessionStorage.removeItem(OLD_STORAGE_KEY);
  } catch {
    // ignore
  }
}
