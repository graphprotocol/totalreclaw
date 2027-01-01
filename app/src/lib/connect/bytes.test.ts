import { describe, it, expect } from "vitest";
import { b64urlToBytesStrict, bytesEqual, concatBytes, hexToBytesStrict, isAllZero, toHex } from "./bytes";

describe("strict decoders", () => {
  it("decodes hex and base64url of the expected length", () => {
    expect(Array.from(hexToBytesStrict("00ff10", 3)!)).toEqual([0, 255, 16]);
    expect(Array.from(b64urlToBytesStrict("AP8Q", 3)!)).toEqual([0, 255, 16]);
  });

  it.each(["0", "zz", "0x00", "00 11"])("rejects malformed hex %j", (h) => {
    expect(hexToBytesStrict(h)).toBeNull();
  });

  it("rejects a wrong length", () => {
    expect(hexToBytesStrict("00", 2)).toBeNull();
    expect(b64urlToBytesStrict("AP8Q", 4)).toBeNull();
  });

  it.each(["", "AP8Q=", "AP+Q", "A", "AP/Q"])("rejects non-base64url %j", (s) => {
    expect(b64urlToBytesStrict(s)).toBeNull();
  });
});

describe("helpers", () => {
  it("toHex, concatBytes, bytesEqual, isAllZero", () => {
    expect(toHex(new Uint8Array([0, 171, 255]))).toBe("00abff");
    expect(Array.from(concatBytes(new Uint8Array([1]), new Uint8Array([2, 3])))).toEqual([1, 2, 3]);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 0]))).toBe(false);
    expect(isAllZero(new Uint8Array(4))).toBe(true);
    expect(isAllZero(new Uint8Array([0, 1]))).toBe(false);
  });
});
