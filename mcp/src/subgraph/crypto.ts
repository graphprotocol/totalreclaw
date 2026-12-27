/**
 * TotalReclaw MCP - Crypto Operations (WASM-backed)
 *
 * Thin wrappers over `@totalreclaw/core` WASM module. Same function
 * signatures as the previous pure-TS implementation so callers don't
 * need to change.
 *
 * The WASM module handles BIP-39 key derivation, XChaCha20-Poly1305 encrypt/
 * decrypt, SHA-256 blind indices, HMAC-SHA256 content fingerprints,
 * and LSH seed derivation.
 *
 * Only BIP-39 phrases are accepted (#942). A phrase with a wrong checksum
 * derives nothing.
 *
 * Key derivation chain (BIP-39 path — handled by WASM):
 *   mnemonic -> BIP-39 PBKDF2 -> 512-bit seed
 *     -> HKDF-SHA256(seed, salt, "totalreclaw-auth-key-v1",       32) -> authKey
 *     -> HKDF-SHA256(seed, salt, "totalreclaw-encryption-key-v1", 32) -> encryptionKey
 *     -> HKDF-SHA256(seed, salt, "openmemory-dedup-v1",           32) -> dedupKey
 */

import * as wasm from '@totalreclaw/core';

import { PHRASE_CHECKSUM_MESSAGE, phraseStatus } from './phrase.js';

// ---------------------------------------------------------------------------
// Key Derivation
// ---------------------------------------------------------------------------

/**
 * Derive encryption keys from a BIP-39 mnemonic.
 *
 * Delegates to the WASM module which performs BIP-39 seed derivation
 * and HKDF key separation.
 */
export function deriveKeysFromMnemonic(
  mnemonic: string,
): { authKey: Buffer; encryptionKey: Buffer; dedupKey: Buffer; salt: Buffer } {
  const result = wasm.deriveKeysFromMnemonic(mnemonic.trim());
  return {
    authKey: Buffer.from(result.auth_key, 'hex'),
    encryptionKey: Buffer.from(result.encryption_key, 'hex'),
    dedupKey: Buffer.from(result.dedup_key, 'hex'),
    salt: Buffer.from(result.salt, 'hex'),
  };
}

/** Throws, with no part of the input, unless `phrase` is a BIP-39 phrase. */
function assertBip39Phrase(phrase: string): void {
  const status = phraseStatus(phrase.trim());
  if (status === 'bad_checksum') throw new Error(PHRASE_CHECKSUM_MESSAGE);
  if (status === 'invalid') throw new Error('Not a BIP-39 recovery phrase.');
}

/**
 * Derive auth, encryption, and dedup keys from a stored recovery phrase.
 *
 * A non-canonical phrase (`non_canonical_whitespace`) derives from the text as
 * it is stored, so its vault stays the same.
 */
export function deriveKeys(
  phrase: string,
): { authKey: Buffer; encryptionKey: Buffer; dedupKey: Buffer; salt: Buffer } {
  assertBip39Phrase(phrase);
  return deriveKeysFromMnemonic(phrase);
}

// ---------------------------------------------------------------------------
// LSH Seed Derivation
// ---------------------------------------------------------------------------

/** Derive the 32-byte seed for the LSH hasher. */
export function deriveLshSeed(
  phrase: string,
  salt: Buffer,
): Uint8Array {
  assertBip39Phrase(phrase);
  const seedHex = wasm.deriveLshSeed(phrase.trim(), salt.toString('hex'));
  return new Uint8Array(Buffer.from(seedHex, 'hex'));
}

// ---------------------------------------------------------------------------
// Auth Key Hash
// ---------------------------------------------------------------------------

/**
 * Compute the SHA-256 hash of the auth key.
 */
export function computeAuthKeyHash(authKey: Buffer): string {
  return wasm.computeAuthKeyHash(authKey.toString('hex'));
}

// ---------------------------------------------------------------------------
// XChaCha20-Poly1305 Encrypt / Decrypt
// ---------------------------------------------------------------------------

/**
 * Encrypt a UTF-8 plaintext string with XChaCha20-Poly1305.
 *
 * Wire format (base64-encoded):
 *   [nonce: 24 bytes][tag: 16 bytes][ciphertext: variable]
 */
export function encrypt(plaintext: string, encryptionKey: Buffer): string {
  return wasm.encrypt(plaintext, encryptionKey.toString('hex'));
}

/**
 * Decrypt a base64-encoded XChaCha20-Poly1305 blob back to a UTF-8 string.
 */
export function decrypt(encryptedBase64: string, encryptionKey: Buffer): string {
  return wasm.decrypt(encryptedBase64, encryptionKey.toString('hex'));
}

