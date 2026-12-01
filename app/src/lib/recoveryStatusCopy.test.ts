import { describe, it, expect } from "vitest";
import { NO_RECOVERY_COPY, PASSKEY_NOT_BACKUP_COPY, FORGET_DEVICE_CONFIRM, DEVICE_FORGETS_COPY } from "./recoveryStatusCopy";

describe("recovery copy", () => {
  it("says when this device forgets the vault, and that the phrase is then needed", () => {
    expect(DEVICE_FORGETS_COPY).toMatch(/for 30 days, this device forgets it/);
    expect(DEVICE_FORGETS_COPY).toMatch(/need your recovery phrase/);
  });

  it("says plainly that we can't recover the vault and that a passkey is no backup", () => {
    expect(NO_RECOVERY_COPY).toBe(
      "We can’t recover your vault. Your recovery phrase is the only way back if you lose your devices.",
    );
    expect(PASSKEY_NOT_BACKUP_COPY).toMatch(/not a backup/);
  });

  it("forgetting a device asks for the phrase and does not promise the passkey", () => {
    expect(FORGET_DEVICE_CONFIRM).toMatch(/recovery phrase/);
    expect(FORGET_DEVICE_CONFIRM).toMatch(/passkey alone won/);
  });
});
