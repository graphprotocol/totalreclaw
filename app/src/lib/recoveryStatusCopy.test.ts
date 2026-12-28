import { describe, it, expect } from "vitest";
import { NO_RECOVERY_COPY, PASSKEY_NOT_BACKUP_COPY, FORGET_DEVICE_CONFIRM, FORGET_DEVICE_SUMMARY, DEVICE_FORGETS_COPY, SESSION_ENDED_COPY } from "./recoveryStatusCopy";

describe("recovery copy", () => {
  it("does not speak of environments to the user", () => {
    expect(SESSION_ENDED_COPY.environment).toBe("Your session ended. Unlock your vault to sign in again.");
  });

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

  it("forgetting a device says what it removes and what it leaves", () => {
    for (const copy of [FORGET_DEVICE_CONFIRM, FORGET_DEVICE_SUMMARY]) {
      expect(copy).toMatch(/every vault’s keys/);
      expect(copy).toMatch(/app’s other data in this browser/);
      expect(copy).toMatch(/does not delete your memories/);
      expect(copy).toMatch(/passkeys in your passkey manager/);
      expect(copy).toMatch(/other open tab/);
    }
  });
});
