import { VAULT_RECORD_TTL_SECONDS } from "./vault/idb";

/**
 * What the product says about recovery. There is no backup of any kind: the
 * browser keeps only passkey-wrapped keys (VaultRecord), never the phrase, and
 * the relay holds nothing that opens a vault.
 */
export const NO_RECOVERY_COPY =
  "We can’t recover your vault. Your recovery phrase is the only way back if you lose your devices.";

export const PASSKEY_NOT_BACKUP_COPY =
  "A passkey unlocks your vault on this device. It is not a backup.";

export const PHRASE_NOT_STORED_COPY =
  "This browser doesn’t keep your recovery phrase, so it can’t show it to you again.";

export const FORGET_DEVICE_SUMMARY =
  "This removes every vault’s keys and this app’s other data in this browser. It does not delete your memories, or the passkeys in your passkey manager. Any other open tab that is already unlocked stays unlocked until you lock or close it, except a copy of this tab (made with “duplicate tab”): it is signed out with this one.";

export const FORGET_DEVICE_CONFIRM = `Forget this device?\n\n${FORGET_DEVICE_SUMMARY}\n\nMake sure you have your recovery phrase: your passkey alone won’t bring you back.`;

export const FORGET_DEVICE_DONE = "Everything this app stored in this browser is gone.";

export const FORGET_DEVICE_FAILED =
  "Couldn’t forget this device. Some data may still be in this browser. Try again, or clear this site’s data in your browser settings.";

/**
 * The sliding TTL in idb.ts: `created_at` moves on a passkey unlock and on every
 * write (both are passkey assertions), not on a page reload. Past it, the record
 * is deleted the next time it is read. Browsers may clear it earlier.
 */
export const DEVICE_FORGETS_COPY = `If you don’t unlock your vault here for ${VAULT_RECORD_TTL_SECONDS / 86400} days, this device forgets it. Your browser may clear it sooner. You then need your recovery phrase.`;

/** The locked screen says why a session ended. */
export const SESSION_ENDED_COPY = {
  idle: "Locked after 30 minutes without use.",
  "max-age": "Your session ended after 8 hours. Unlock your vault to continue.",
  expired: "Your sign-in ran out. Unlock your vault to sign in again.",
  ended: "Your session was ended. Unlock your vault to sign in again.",
  environment: "Your sign-in belongs to another TotalReclaw environment. Unlock your vault to sign in again.",
  updated: "The app was updated. Unlock your vault once more to continue.",
  everywhere: "Every session was ended. Unlock your vault to sign in again.",
  noSignIn: "Couldn’t sign out everywhere: the service has no sign-in right now. Unlock your vault to continue.",
} as const;

export const SIGN_OUT_EVERYWHERE_COPY =
  "This ends every open session. It does not disconnect a device that holds your keys: that device signs in again.";

export const SIGN_OUT_EVERYWHERE_FAILED = "Couldn’t sign out everywhere.";
