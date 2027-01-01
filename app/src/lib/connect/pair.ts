/**
 * L3 — phrase-safety. `totalreclaw-pair-v2` SEAL side, browser port.
 *
 * Byte-for-byte the construction the gateways open
 * (`python/src/totalreclaw/pair/crypto.py`, `mcp/src/pair-crypto.ts`) and
 * the relay pair page seals (`totalreclaw-relay` `src/routes/pair-html.ts`):
 *
 *   shared = X25519(device_sk, enclave_pk)
 *   k_enc  = HKDF-SHA256(ikm = shared, salt = UTF-8(sid), info = "totalreclaw-pair-v2", 32)
 *   ct     = AES-256-GCM(k_enc, nonce[12], plaintext, AD = UTF-8(sid))   // ct = ciphertext || 16-byte tag
 *
 * Every wire field is unpadded base64url. Pinned by the cross-language
 * vector in tests/parity/fixtures/pair-v2-seal-v1.json.
 *
 * Uses @noble (already an app dependency) rather than WebCrypto X25519, so
 * it runs in every browser and in-app webview the connect page can open in.
 *
 * INVARIANTS: never log/print/transmit the device private key, the shared
 * secret, k_enc or the plaintext. `sealPairV2` wipes the plaintext buffer
 * and every intermediate secret before returning, on success and on error.
 */
import { x25519 } from "@noble/curves/ed25519";
import { gcm } from "@noble/ciphers/aes";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";
import { b64urlEncode } from "../base64url";
import { b64urlToBytesStrict, isAllZero } from "./bytes";

export const PAIR_V2_HKDF_INFO = "totalreclaw-pair-v2";
export const PAIR_V2_KEY_BYTES = 32;
export const PAIR_V2_NONCE_BYTES = 12;
export const X25519_KEY_BYTES = 32;

/** The three sealed fields of a `/connect/{id}/complete` body. */
export interface SealedPairV2 {
  client_pubkey: string;
  nonce: string;
  ciphertext: string;
}

/**
 * Deterministic seal with caller-supplied device key and nonce. Used by
 * `sealPairV2` (random key + nonce) and by the parity test. Does NOT wipe
 * its inputs — the caller owns them.
 */
export function sealPairV2WithKeys(opts: {
  devicePrivateKey: Uint8Array;
  enclavePublicKey: Uint8Array;
  sid: string;
  nonce: Uint8Array;
  plaintext: Uint8Array;
}): SealedPairV2 {
  if (opts.devicePrivateKey.length !== X25519_KEY_BYTES) throw new Error("pair-v2: device key must be 32 bytes");
  if (opts.enclavePublicKey.length !== X25519_KEY_BYTES) throw new Error("pair-v2: enclave key must be 32 bytes");
  if (opts.nonce.length !== PAIR_V2_NONCE_BYTES) throw new Error("pair-v2: nonce must be 12 bytes");
  if (typeof opts.sid !== "string" || opts.sid.length === 0) throw new Error("pair-v2: sid is required");

  let shared: Uint8Array | null = null;
  let kEnc: Uint8Array | null = null;
  try {
    const clientPub = x25519.getPublicKey(opts.devicePrivateKey);
    shared = x25519.getSharedSecret(opts.devicePrivateKey, opts.enclavePublicKey);
    if (isAllZero(shared)) throw new Error("pair-v2: enclave key is a low-order point");
    const sidBytes = new TextEncoder().encode(opts.sid);
    kEnc = hkdf(sha256, shared, sidBytes, new TextEncoder().encode(PAIR_V2_HKDF_INFO), PAIR_V2_KEY_BYTES);
    const ciphertext = gcm(kEnc, opts.nonce, sidBytes).encrypt(opts.plaintext);
    return {
      client_pubkey: b64urlEncode(clientPub),
      nonce: b64urlEncode(opts.nonce),
      ciphertext: b64urlEncode(ciphertext),
    };
  } finally {
    shared?.fill(0);
    kEnc?.fill(0);
  }
}

/**
 * `sealPairV2` for a request that is answered: `open` reads the one reply that
 * the server seals with the same keys under `replySid`, then wipes the device
 * key. Only the holder of the private key of `enclavePublicKey` can make it.
 */
export function sealForReply(opts: {
  enclavePublicKey: Uint8Array;
  sid: string;
  replySid: string;
  plaintext: Uint8Array;
}): { sealed: SealedPairV2; open: (reply: { nonce: unknown; ciphertext: unknown }) => Uint8Array } {
  const devicePrivateKey = x25519.utils.randomPrivateKey();
  const nonce = crypto.getRandomValues(new Uint8Array(PAIR_V2_NONCE_BYTES));
  const { enclavePublicKey, sid, replySid } = opts;
  let sealed: SealedPairV2;
  try {
    sealed = sealPairV2WithKeys({ devicePrivateKey, enclavePublicKey, sid, nonce, plaintext: opts.plaintext });
  } catch (e) {
    devicePrivateKey.fill(0);
    throw e;
  } finally {
    opts.plaintext.fill(0);
  }
  return {
    sealed,
    open(reply) {
      let shared: Uint8Array | null = null;
      let kDec: Uint8Array | null = null;
      try {
        if (typeof reply.nonce !== "string" || typeof reply.ciphertext !== "string") throw new Error("pair-v2: no reply");
        const replyNonce = b64urlToBytesStrict(reply.nonce, PAIR_V2_NONCE_BYTES);
        const ciphertext = b64urlToBytesStrict(reply.ciphertext);
        if (!replyNonce || !ciphertext) throw new Error("pair-v2: unreadable reply");
        shared = x25519.getSharedSecret(devicePrivateKey, enclavePublicKey);
        const sidBytes = new TextEncoder().encode(replySid);
        kDec = hkdf(sha256, shared, sidBytes, new TextEncoder().encode(PAIR_V2_HKDF_INFO), PAIR_V2_KEY_BYTES);
        return gcm(kDec, replyNonce, sidBytes).decrypt(ciphertext);
      } finally {
        devicePrivateKey.fill(0);
        shared?.fill(0);
        kDec?.fill(0);
      }
    },
  };
}

/**
 * Seal `plaintext` to the enclave's verified per-session key with a fresh
 * ephemeral device key and a random 12-byte nonce. CONSUMES `plaintext`:
 * the buffer is zeroed before this returns (also when it throws).
 */
export function sealPairV2(opts: { enclavePublicKey: Uint8Array; sid: string; plaintext: Uint8Array }): SealedPairV2 {
  const devicePrivateKey = x25519.utils.randomPrivateKey();
  const nonce = crypto.getRandomValues(new Uint8Array(PAIR_V2_NONCE_BYTES));
  try {
    return sealPairV2WithKeys({
      devicePrivateKey,
      enclavePublicKey: opts.enclavePublicKey,
      sid: opts.sid,
      nonce,
      plaintext: opts.plaintext,
    });
  } finally {
    devicePrivateKey.fill(0);
    opts.plaintext.fill(0);
  }
}
