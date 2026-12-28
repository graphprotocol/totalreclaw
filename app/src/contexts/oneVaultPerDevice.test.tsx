// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { keys, clear, get, set, del } from "idb-keyval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const B = "legal winner thank year wave sausage worth useful legal winner thank yellow";
// The relay derives the Smart Account from the EOA. Vault B sorts BEFORE vault
// A as an IndexedDB key, so "first key" picks B.
const SA = { A: "0x" + "ff".repeat(20), B: "0x" + "00".repeat(19) + "01" };
const EOA_A = "0x9858effd232b4033e47d90003d41ec34ecaeda94";

const secret = vi.hoisted(() => () => ({ credentialId: new Uint8Array(16).fill(7), prfSecret: new Uint8Array(32).fill(9) }));
const enrol = vi.hoisted(() => vi.fn());
const prf = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  enrolPasskey: enrol,
  getPrfSecret: prf,
}));
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => "ok",
}));

const { CryptoProvider, useCrypto } = await import("./CryptoContext");
const { App } = await import("../App");
const { deriveEoaPrivateKey } = await import("../lib/crypto");

let ctx: ReturnType<typeof useCrypto>;
const Grab = () => ((ctx = useCrypto()), null);
let root: Root | null = null;
let host: HTMLDivElement;
let registered = 0;

async function mount(path?: string) {
  if (root) await act(async () => root!.unmount());
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <CryptoProvider>
          <Grab />
          {path && <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>}
        </CryptoProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
}
/** A fresh browser session on the same device. */
const reboot = (path?: string) => (sessionStorage.clear(), mount(path));
const vaults = async () => (await keys()).map((k) => String(k).split(":").pop());
const run = async (fn: () => Promise<unknown>) => {
  let err: unknown = null;
  await act(async () => void (await fn().catch((e) => (err = e))));
  return err as Error | null;
};

beforeEach(async () => {
  registered = 0;
  prf.mockReset().mockImplementation(async () => secret());
  enrol.mockReset().mockImplementation(async () => ({ credentialId: new Uint8Array(16).fill(7) }));
  localStorage.clear();
  sessionStorage.clear();
  await clear();
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/register") registered++;
    // A relay without sign-in (signIn.flows.test.tsx covers one with it).
    if (u.pathname === "/v1/auth/challenge") return new Response("{}", { status: 404 });
    const sa = u.searchParams.get("eoa")?.toLowerCase() === EOA_A ? SA.A : SA.B;
    return new Response(JSON.stringify({ success: true, smart_account: sa, address: sa, user_id: "u" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  await mount();
});
afterEach(async () => {
  await act(async () => root!.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

async function vaultAThenReboot(path?: string) {
  expect(await run(() => ctx.bootstrap({ mnemonic: A }))).toBeNull();
  expect(await vaults()).toEqual([SA.A]);
  await reboot(path);
}

describe("a device holds one vault", () => {
  for (const [name, enter] of [
    ["create or import", () => ctx.bootstrap({ mnemonic: B })],
    ["phrase recovery", () => ctx.unlockWithPhrase(B, { reEnrol: true })],
    ["phrase recovery without a new passkey", () => ctx.unlockWithPhrase(B)],
  ] as const) {
    it(`${name} of a DIFFERENT vault is refused, before any passkey or registration`, async () => {
      await vaultAThenReboot();
      expect(ctx.status).toBe("locked");
      enrol.mockClear();
      registered = 0;
      const err = await run(enter);
      expect(await vaults()).toEqual([SA.A]);
      expect(err?.message).toMatch(/Forget this device/);
      expect(enrol).not.toHaveBeenCalled();
      expect(registered).toBe(0);
      expect(ctx.status).toBe("locked");
    });
  }

  for (const [name, enter] of [
    ["import", () => ctx.bootstrap({ mnemonic: A })],
    ["phrase recovery", () => ctx.unlockWithPhrase(A, { reEnrol: true })],
  ] as const) {
    it(`${name} of the SAME vault works`, async () => {
      await vaultAThenReboot();
      expect(await run(enter)).toBeNull();
      expect(ctx.smartAccount).toBe(SA.A);
      expect(await vaults()).toEqual([SA.A]);
    });
  }

  it.each([
    ["create or import", () => ctx.bootstrap({ mnemonic: B })],
    ["phrase recovery", () => ctx.unlockWithPhrase(B, { reEnrol: true })],
  ] as const)("%s: a vault stored by another tab during the passkey prompt is not joined by a second", async (_n, enter) => {
    await vaultAThenReboot();
    const recA = (await get((await keys())[0]))!;
    const key = (await keys())[0];
    await clear();
    await reboot();
    enrol.mockImplementation(async () => {
      await set(key, recA);
      return { credentialId: new Uint8Array(16).fill(7) };
    });
    const err = await run(enter);
    expect(await vaults()).toEqual([SA.A]);
    expect(err?.message).toMatch(/Forget this device/);
  });

  it("an expired record does not block a new vault", async () => {
    await vaultAThenReboot();
    const key = (await keys())[0];
    const rec = (await get<{ created_at: number }>(key))!;
    // No reboot after ageing it: the boot check would purge it and hide a bad guard.
    await set(key, { ...rec, created_at: rec.created_at - 31 * 24 * 3600 });
    expect(await run(() => ctx.bootstrap({ mnemonic: B }))).toBeNull();
    expect(await vaults()).toEqual([SA.B]);
  });
});

describe("a device that already holds two vaults", () => {
  async function two() {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const [key] = await keys();
    const rec = await get(key);
    await clear();
    await reboot();
    await run(() => ctx.bootstrap({ mnemonic: B }));
    await set(key, rec);
    expect(await vaults()).toEqual([SA.B, SA.A]);
    await reboot();
  }

  it("either vault can still be opened with its phrase", async () => {
    await two();
    expect(await run(() => ctx.unlockWithPhrase(A, { reEnrol: true }))).toBeNull();
    expect(ctx.smartAccount).toBe(SA.A);
  });

  it("a write signs with the OPEN vault's key, not the first record's", async () => {
    await two();
    await run(() => ctx.unlockWithPhrase(A, { reEnrol: true }));
    let used = "";
    await run(() => ctx.withMasterKey(async (k) => void (used = Array.from(k).join())));
    expect(used).toBe(Array.from(await deriveEoaPrivateKey(A)).join());
  });
});

describe("Forget this device removes every local record", () => {
  async function dirty() {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const [key] = await keys();
    const rec = await get<{ created_at: number }>(key);
    await set(String(key).replace(/.$/, "0"), rec); // a second vault
    await set(String(key).replace(/.$/, "1"), { ...rec!, created_at: 1 }); // expired
    await set(String(key).replace(/.$/, "2"), null); // unreadable
    await set("someone-else:key", 1);
    localStorage.setItem("totalreclaw-spa:file-backup-at:0xabc", "2026-01-01");
    localStorage.setItem("other-app", "keep");
    sessionStorage.setItem("totalreclaw-spa:extra", "x");
    sessionStorage.setItem("other-app", "keep");
  }
  const left = async () => ({
    idb: (await keys()).map(String),
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
  });
  const CLEAN = { idb: ["someone-else:key"], local: ["other-app"], session: ["other-app"] };

  it("while unlocked", async () => {
    await dirty();
    expect(await run(() => ctx.forgetDevice())).toBeNull();
    expect(await left()).toEqual(CLEAN);
    expect([ctx.status, ctx.keys, ctx.smartAccount]).toEqual(["no-vault", null, null]);
  });

  it("while locked after a cold load", async () => {
    await dirty();
    sessionStorage.removeItem("totalreclaw-spa:session:v2");
    await mount();
    expect(ctx.status).toBe("locked");
    await run(() => ctx.forgetDevice());
    expect(await left()).toEqual(CLEAN);
    expect(ctx.status).toBe("no-vault");
  });

  it("on the no-vault view, where leftovers can still exist", async () => {
    localStorage.setItem("totalreclaw-spa:file-backup-at:0xabc", "2026-01-01");
    await set("totalreclaw-spa:vault:0x9", null);
    await mount("/unlock");
    expect(ctx.status).toBe("no-vault");
    vi.stubGlobal("confirm", () => true);
    const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Forget this device");
    await act(async () => b!.click());
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(await left()).toEqual({ idb: [], local: [], session: [] });
    expect(ctx.status).toBe("no-vault");
  });

  it("zeroes the keys that were in memory", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const { encryptionKey, tagKeys } = ctx.keys!;
    await run(() => ctx.forgetDevice());
    for (const k of [encryptionKey, tagKeys!.lshSeed, tagKeys!.dedupKey]) expect(k.every((b) => b === 0)).toBe(true);
  });

  it("a failure is reported, and the app does not claim the device is forgotten", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(() => {
      throw new Error("idb down");
    });
    const err = await run(() => ctx.forgetDevice());
    spy.mockRestore();
    expect(err?.message).toMatch(/idb down/);
    expect(ctx.status).toBe("unlocked");
    expect(await vaults()).toEqual([SA.A]);
  });
});

describe("a write needs a known open vault", () => {
  it("withMasterKey fails closed when no vault is open, with no passkey prompt and no signing", async () => {
    await vaultAThenReboot();
    expect(ctx.smartAccount).toBeNull();
    prf.mockClear();
    const sign = vi.fn();
    const err = await run(() => ctx.withMasterKey(sign));
    expect(err?.message).toMatch(/Unlock your vault first/);
    expect(prf).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it("withMasterKey fails closed when a restored session names no vault", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const k = "totalreclaw-spa:session:v2";
    sessionStorage.setItem(k, JSON.stringify({ ...JSON.parse(sessionStorage.getItem(k)!), walletAddress: "" }));
    await mount();
    expect(ctx.keys).not.toBeNull();
    const sign = vi.fn();
    expect((await run(() => ctx.withMasterKey(sign)))?.message).toMatch(/Unlock your vault first/);
    expect(sign).not.toHaveBeenCalled();
  });

  it("withMasterKey fails closed after lock()", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    await act(async () => ctx.lock());
    const sign = vi.fn();
    expect((await run(() => ctx.withMasterKey(sign)))?.message).toMatch(/Unlock your vault first/);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe("a TTL refresh never brings back a record another tab forgot", () => {
  it("passkey unlock", async () => {
    await vaultAThenReboot();
    const [key] = await keys();
    prf.mockImplementationOnce(async () => (await del(key), secret()));
    await run(() => ctx.unlock());
    expect(await vaults()).toEqual([]);
  });

  it("write", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const [key] = await keys();
    await run(() => ctx.withMasterKey(async () => void (await del(key))));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(await vaults()).toEqual([]);
  });

  it("but an ordinary unlock and write do refresh it", async () => {
    await vaultAThenReboot();
    const [key] = await keys();
    const age = async () => set(key, { ...(await get<object>(key))!, created_at: 1_000 + Math.floor(Date.now() / 1000) - 86_400 });
    const now = Math.floor(Date.now() / 1000);
    await age();
    await run(() => ctx.unlock());
    expect((await get<{ created_at: number }>(key))!.created_at).toBeGreaterThanOrEqual(now);
    await age();
    await run(() => ctx.withMasterKey(async () => {}));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect((await get<{ created_at: number }>(key))!.created_at).toBeGreaterThanOrEqual(now);
  });
});

describe("the way out of a blocked device", () => {
  it("/bootstrap on a locked device goes to the unlock page", async () => {
    await vaultAThenReboot("/bootstrap");
    expect(host.textContent).toContain("Unlock with passkey");
    expect(host.textContent).not.toContain("Create a new vault");
  });

  for (const ok of [true, false]) {
    it(`Forget this device on the locked page ${ok ? "clears the record" : "does nothing when declined"}`, async () => {
      await vaultAThenReboot("/unlock");
      vi.stubGlobal("confirm", () => ok);
      const b = [...host.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Forget this device");
      await act(async () => b!.click());
      await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
      expect(await vaults()).toEqual(ok ? [] : [SA.A]);
      expect(ctx.status).toBe(ok ? "no-vault" : "locked");
    });
  }
});
