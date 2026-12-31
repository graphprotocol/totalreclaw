import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { saveSessionKeys, loadSession, clearSessionKeys, SESSION_MAX_AGE_SECONDS, markSessionUsed } from "./session-storage";
import type { SessionKeys } from "../types";

// vitest.config.ts runs this suite under environment: "node" (no jsdom), so
// sessionStorage isn't a global here — stand in a minimal Storage-shaped
// polyfill, same spirit as idb.test.ts importing fake-indexeddb/auto.
class MemoryStorage {
  private store = new Map<string, string>();
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  clear(): void {
    this.store.clear();
  }
}

beforeEach(() => {
  (globalThis as { sessionStorage?: unknown }).sessionStorage = new MemoryStorage();
  // The clock stands still: several tests sit exactly on a limit.
  vi.useFakeTimers({ now: new Date("2026-01-15T12:00:00Z"), toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

const KEY = "totalreclaw-spa:session:v2";
const OLD_KEY = "totalreclaw-spa:session:v1";

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** A signed-in session. */
function keys(overrides: Partial<SessionKeys> = {}): SessionKeys {
  return {
    bearer: "tra_stg_T1",
    signIn: { receivedAt: nowSeconds(), expiresIn: 86400 },
    encryptionKey: new Uint8Array(32).fill(0x22),
    eoaAddress: "0xEoaAddress",
    walletAddress: "0xWalletAddress",
    chainId: 100,
    ...overrides,
  };
}
/** A session on a relay without sign-in: the auth key is the bearer. */
const legacy = () => keys({ bearer: "11".repeat(32), signIn: undefined });

const stored = () => JSON.parse(sessionStorage.getItem(KEY)!);
const rewrite = (change: (rec: Record<string, unknown>) => void) => {
  const rec = stored();
  change(rec);
  sessionStorage.setItem(KEY, JSON.stringify(rec));
};
const restored = () => {
  const got = loadSession();
  return got && "keys" in got ? got.keys : null;
};

describe("session-storage (version 2)", () => {
  it("returns null when nothing is persisted", () => {
    expect(loadSession()).toBeNull();
  });

  it("round-trips a signed-in session", () => {
    const sk = keys();
    saveSessionKeys(sk);
    expect(restored()).toEqual(sk);
  });

  it("signed in, it holds the token and no auth key", () => {
    saveSessionKeys(keys());
    expect(Object.keys(stored()).sort()).toEqual(
      [
        "access_token", "chainId", "encryptionKey", "eoaAddress", "expires_in", "token_received_at",
        "unlocked_at", "used_at", "v", "walletAddress",
      ].sort(),
    );
    expect(stored()).toMatchObject({ v: 2, access_token: "tra_stg_T1", expires_in: 86400 });
  });

  it("on a relay without sign-in it holds the auth key, as today", () => {
    saveSessionKeys(legacy());
    expect(Object.keys(stored()).sort()).toEqual(
      ["auth_key", "chainId", "encryptionKey", "eoaAddress", "unlocked_at", "used_at", "v", "walletAddress"].sort(),
    );
    expect(restored()).toEqual(legacy());
  });

  it("with the search-tag keys it holds two more fields, still no phrase", () => {
    const tagKeys = { lshSeed: new Uint8Array(32).fill(0x33), dedupKey: new Uint8Array(32).fill(0x44) };
    saveSessionKeys(keys({ tagKeys }));
    expect(Object.keys(stored())).toEqual(expect.arrayContaining(["lshSeed", "dedupKey"]));
    expect(Object.keys(stored())).toHaveLength(12);
    expect(restored()!.tagKeys).toEqual(tagKeys);
    saveSessionKeys(keys({ tagKeys: { ...tagKeys, dedupKey: new Uint8Array(16) } }));
    expect(loadSession()).toBeNull();
  });

  it("drops a version 1 session and says that the app changed", () => {
    sessionStorage.setItem(OLD_KEY, JSON.stringify({ v: 1, authKey: "x", authKeyHex: "11".repeat(32) }));
    expect(loadSession()).toEqual({ ended: "updated" });
    expect(sessionStorage.getItem(OLD_KEY)).toBeNull();
    expect(loadSession()).toBeNull();
  });

  it("drops both versions when both are there, and hands back the token", () => {
    saveSessionKeys(keys());
    sessionStorage.setItem(OLD_KEY, "{}");
    expect(loadSession()).toEqual({ ended: "updated", token: "tra_stg_T1" });
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(loadSession()).toBeNull();
  });

  it("ends a session not used for 30 minutes, and hands back the token", () => {
    saveSessionKeys(keys());
    const rec = stored();
    sessionStorage.setItem(KEY, JSON.stringify({ ...rec, used_at: rec.used_at - 30 * 60 - 1 }));
    expect(loadSession()).toEqual({ ended: "idle", token: "tra_stg_T1" });
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("counts the 30 minutes from the last use", () => {
    vi.useFakeTimers({ now: 0 });
    saveSessionKeys(keys({ signIn: { receivedAt: 0, expiresIn: 86_400 } }));
    vi.setSystemTime(20 * 60_000);
    markSessionUsed();
    vi.setSystemTime(45 * 60_000);
    expect(loadSession()).toHaveProperty("keys");
  });

  it("says when the tab was unlocked", () => {
    saveSessionKeys(keys());
    expect(loadSession()).toMatchObject({ unlockedAt: stored().unlocked_at });
  });

  it("clearSessionKeys removes the persisted session", () => {
    saveSessionKeys(keys());
    sessionStorage.setItem(OLD_KEY, "{}");
    clearSessionKeys();
    expect(sessionStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem(OLD_KEY)).toBeNull();
  });

  it.each([
    ["malformed JSON", () => sessionStorage.setItem(KEY, "{not json")],
    ["another version", () => rewrite((r) => (r.v = 3))],
    ["no bearer", () => rewrite((r) => delete r.access_token)],
    ["a token without its lifetime", () => rewrite((r) => delete r.expires_in)],
    ["a key of the wrong size", () => rewrite((r) => (r.encryptionKey = btoa("too-short")))],
  ])("reads %s as absent", (_name, damage) => {
    saveSessionKeys(keys());
    damage();
    expect(loadSession()).toBeNull();
  });

  it("saveSessionKeys does not throw when sessionStorage is unavailable", () => {
    (globalThis as { sessionStorage?: unknown }).sessionStorage = {
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(() => saveSessionKeys(keys())).not.toThrow();
  });

  it("loadSession returns null when sessionStorage.getItem throws", () => {
    (globalThis as { sessionStorage?: unknown }).sessionStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(loadSession()).toBeNull();
  });
});

describe("how long a session lasts in a tab", () => {
  it("saveSessionKeys stamps unlocked_at to now", () => {
    saveSessionKeys(keys());
    expect(stored().unlocked_at).toBe(nowSeconds());
  });

  it("is still live exactly at 8 hours, and a reload does not move the clock", () => {
    saveSessionKeys(keys());
    rewrite((r) => (r.unlocked_at = nowSeconds() - SESSION_MAX_AGE_SECONDS));
    const before = stored().unlocked_at;
    expect(restored()).not.toBeNull();
    expect(restored()).not.toBeNull();
    expect(stored().unlocked_at).toBe(before);
  });

  it("ends after 8 hours, and hands back the token so that it can be ended", () => {
    saveSessionKeys(keys());
    rewrite((r) => (r.unlocked_at = nowSeconds() - SESSION_MAX_AGE_SECONDS - 1));
    expect(loadSession()).toEqual({ ended: "max-age", token: "tra_stg_T1" });
    expect(sessionStorage.getItem(KEY)).toBeNull();
  });

  it("ends when the token's own lifetime is over", () => {
    saveSessionKeys(keys({ signIn: { receivedAt: nowSeconds() - 3600, expiresIn: 3600 } }));
    expect(loadSession()).toEqual({ ended: "expired" });
  });
});
