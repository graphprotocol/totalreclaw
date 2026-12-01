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

export const FORGET_DEVICE_CONFIRM =
  "Forget this device? Your vault stays safe on-chain — this only removes the keys from this browser. Make sure you have your recovery phrase: your passkey alone won’t bring you back.";
