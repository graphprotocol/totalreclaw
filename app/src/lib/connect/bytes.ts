/**
 * Strict byte helpers for the connect page. Every decoder returns `null`
 * on malformed input instead of throwing or silently truncating, so the
 * callers can fail closed with a typed error.
 */
import { b64urlDecode } from "../base64url";

const HEX_RE = /^[0-9a-fA-F]*$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;

/** Decode hex (no `0x`). `null` if malformed or not `expectedLen` bytes. */
export function hexToBytesStrict(hex: string, expectedLen?: number): Uint8Array | null {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !HEX_RE.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  if (expectedLen !== undefined && out.length !== expectedLen) return null;
  return out;
}

/** Decode unpadded base64url. `null` if malformed or not `expectedLen` bytes. */
export function b64urlToBytesStrict(s: string, expectedLen?: number): Uint8Array | null {
  if (typeof s !== "string" || s.length === 0 || !B64URL_RE.test(s) || s.length % 4 === 1) return null;
  let out: Uint8Array;
  try {
    out = b64urlDecode(s);
  } catch {
    return null;
  }
  if (expectedLen !== undefined && out.length !== expectedLen) return null;
  return out;
}

/** Lowercase hex, no `0x`. */
export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

/** Constant-time comparison for equal-length inputs; `false` on length mismatch. */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (const b of bytes) acc |= b;
  return acc === 0;
}
