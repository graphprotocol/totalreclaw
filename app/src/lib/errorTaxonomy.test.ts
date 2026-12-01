import { describe, it, expect } from "vitest";
import { mapUnlockError } from "./errorTaxonomy";
import { PrfUnsupportedError } from "./auth/passkey";
import { OtherVaultOnDeviceError } from "./vault/idb";

describe("mapUnlockError", () => {
  it("maps PrfUnsupportedError to prf-unsupported, keeping its own message", () => {
    const e = new PrfUnsupportedError();
    const mapped = mapUnlockError(e);
    expect(mapped.kind).toBe("prf-unsupported");
    expect(mapped.message).toBe(e.message);
  });

  it("maps OtherVaultOnDeviceError to other-vault, keeping its own message", () => {
    const e = new OtherVaultOnDeviceError();
    expect(mapUnlockError(e)).toEqual({ kind: "other-vault", message: e.message });
  });

  it("maps a NotAllowedError DOMException to cancelled", () => {
    const e = new DOMException("The operation either timed out or was not allowed", "NotAllowedError");
    const mapped = mapUnlockError(e);
    expect(mapped.kind).toBe("cancelled");
    expect(mapped.message).toBe("Unlock cancelled.");
  });

  it("maps the passkey.ts null-credential Error (message contains 'cancelled') to cancelled", () => {
    const mapped = mapUnlockError(new Error("Passkey unlock was cancelled."));
    expect(mapped.kind).toBe("cancelled");
  });

  it("maps a TypeError (fetch network failure) to offline", () => {
    const mapped = mapUnlockError(new TypeError("Failed to fetch"));
    expect(mapped.kind).toBe("offline");
    expect(mapped.message).toMatch(/can.t reach/i);
  });

  it("anything else is unwrap-failed and points at the recovery phrase", () => {
    const mapped = mapUnlockError(new Error("bad decrypt"));
    expect(mapped.message).toMatch(/try your recovery phrase/i);
  });

  it("every mapped kind has a non-empty message (no state leaves the user without a forward path)", () => {
    const cases: unknown[] = [
      new PrfUnsupportedError(),
      new DOMException("x", "NotAllowedError"),
      new Error("cancelled"),
      new TypeError("Failed to fetch"),
      new Error("anything else"),
    ];
    for (const e of cases) {
      expect(mapUnlockError(e).message.length).toBeGreaterThan(0);
    }
  });
});
