/**
 * Test-only helpers for the connect modules (imported by *.test.ts only).
 * `openPairV2WithNodeCrypto` is an independent re-implementation of the
 * gateway OPEN side using node:crypto — the same primitives
 * mcp/src/pair-crypto.ts uses — so the SPA seal is checked against a
 * second implementation, not against itself.
 */
import { createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from "node:crypto";

function b64u(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function openPairV2WithNodeCrypto(opts: {
  enclavePrivateKey: Uint8Array;
  clientPubB64: string;
  sid: string;
  nonceB64: string;
  ciphertextB64: string;
}): Buffer {
  const temp = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(opts.enclavePrivateKey), x: "" }, format: "jwk" });
  const x = (createPublicKey(temp).export({ format: "jwk" }) as { x: string }).x;
  const priv = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(opts.enclavePrivateKey), x }, format: "jwk" });
  const pub = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: opts.clientPubB64 }, format: "jwk" });
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const kEnc = Buffer.from(hkdfSync("sha256", shared, Buffer.from(opts.sid, "utf-8"), Buffer.from("totalreclaw-pair-v2", "utf-8"), 32));
  const combined = Buffer.from(opts.ciphertextB64, "base64url");
  const ct = combined.subarray(0, combined.length - 16);
  const tag = combined.subarray(combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", kEnc, Buffer.from(opts.nonceB64, "base64url"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from(opts.sid, "utf-8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** The server's reply to an opened message: the same keys, another `sid`. */
export function sealPairV2WithNodeCrypto(opts: {
  enclavePrivateKey: Uint8Array;
  clientPubB64: string;
  sid: string;
  plaintext: string;
}): { nonce: string; ciphertext: string } {
  const temp = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(opts.enclavePrivateKey), x: "" }, format: "jwk" });
  const x = (createPublicKey(temp).export({ format: "jwk" }) as { x: string }).x;
  const priv = createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(opts.enclavePrivateKey), x }, format: "jwk" });
  const pub = createPublicKey({ key: { kty: "OKP", crv: "X25519", x: opts.clientPubB64 }, format: "jwk" });
  const shared = diffieHellman({ privateKey: priv, publicKey: pub });
  const kEnc = Buffer.from(hkdfSync("sha256", shared, Buffer.from(opts.sid, "utf-8"), Buffer.from("totalreclaw-pair-v2", "utf-8"), 32));
  const nonce = Buffer.alloc(12, 3);
  const cipher = createCipheriv("aes-256-gcm", kEnc, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(opts.sid, "utf-8"));
  const ct = Buffer.concat([cipher.update(opts.plaintext, "utf-8"), cipher.final(), cipher.getAuthTag()]);
  return { nonce: b64u(nonce), ciphertext: b64u(ct) };
}
