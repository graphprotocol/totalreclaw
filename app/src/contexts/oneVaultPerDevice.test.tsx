// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { keys, clear, get, set } from "idb-keyval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const B = "legal winner thank year wave sausage worth useful legal winner thank yellow";
// The relay derives the Smart Account from the EOA. Vault B sorts BEFORE vault
// A as an IndexedDB key, so "first key" picks B.
const SA = { A: "0x" + "ff".repeat(20), B: "0x" + "00".repeat(19) + "01" };
const EOA_A = "0x9858effd232b4033e47d90003d41ec34ecaeda94";

const enrol = vi.hoisted(() => vi.fn());
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  enrolPasskey: enrol,
  getPrfSecret: async () => ({ credentialId: new Uint8Array(16).fill(7), prfSecret: new Uint8Array(32).fill(9) }),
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
  enrol.mockReset().mockImplementation(async () => ({ credentialId: new Uint8Array(16).fill(7) }));
  localStorage.clear();
  sessionStorage.clear();
  await clear();
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(String(url));
    if (u.pathname === "/v1/register") registered++;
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

describe("forgetting one of two vaults", () => {
  it("leaves the device locked, with the other vault", async () => {
    await run(() => ctx.bootstrap({ mnemonic: A }));
    const [key] = await keys();
    const rec = await get(key);
    await clear();
    await reboot();
    await run(() => ctx.bootstrap({ mnemonic: B }));
    await set(key, rec);
    await run(() => ctx.forgetDevice());
    expect(await vaults()).toEqual([SA.A]);
    expect(ctx.status).toBe("locked");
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
