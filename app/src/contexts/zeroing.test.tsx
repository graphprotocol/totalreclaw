// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { it, expect, vi, beforeEach, afterEach, describe } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clear } from "idb-keyval";
import { resetSignInMemory } from "../lib/auth/signIn";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
// Every transient secret handed to CryptoContext, by reference.
const held = vi.hoisted(() => ({ master: [] as Uint8Array[], prf: [] as Uint8Array[], wrap: [] as Uint8Array[], signed: [] as Uint8Array[], vault: [] as Uint8Array[], failAt: "", hasSignIn: false }));
const boom = (at: string) => {
  if (held.failAt === at) throw new Error(`fail:${at}`);
};

vi.mock("../lib/crypto", async (orig) => {
  const real = await orig<typeof import("../lib/crypto")>();
  return {
    ...real,
    deriveEoaPrivateKey: async (m: string) => {
      const k = await real.deriveEoaPrivateKey(m);
      held.master.push(k);
      return k;
    },
    deriveSessionKeys: async (...a: Parameters<typeof real.deriveSessionKeys>) => {
      const k = await real.deriveSessionKeys(...a);
      held.vault.push(k.encryptionKey, k.tagKeys.lshSeed, k.tagKeys.dedupKey);
      return k;
    },
  };
});
vi.mock("../lib/auth/signIn", async (orig) => {
  const real = await orig<typeof import("../lib/auth/signIn")>();
  return {
    ...real,
    signLogin: (...a: Parameters<typeof real.signLogin>) => {
      held.signed.push(a[1]);
      return real.signLogin(...a);
    },
  };
});
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  enrolPasskey: async () => (boom("enrol"), { credentialId: new Uint8Array(16).fill(7) }),
  getPrfSecret: async () => {
    const prfSecret = new Uint8Array(32).fill(9);
    held.prf.push(prfSecret);
    return { credentialId: new Uint8Array(16).fill(7), prfSecret };
  },
}));
vi.mock("../lib/auth/wrap", async (orig) => {
  const real = await orig<typeof import("../lib/auth/wrap")>();
  return {
    ...real,
    deriveMasterWrapSecret: (p: Uint8Array) => {
      const w = real.deriveMasterWrapSecret(p);
      held.wrap.push(w);
      return w;
    },
    wrapKey: (...a: Parameters<typeof real.wrapKey>) => (boom("wrap"), real.wrapKey(...a)),
    unwrapKey: (...a: Parameters<typeof real.unwrapKey>) => {
      const k = real.unwrapKey(...a);
      held.vault.push(k);
      return k;
    },
  };
});
vi.mock("../lib/vault/idb", async (orig) => {
  const real = await orig<typeof import("../lib/vault/idb")>();
  return { ...real, saveVaultRecord: async (r: Parameters<typeof real.saveVaultRecord>[0]) => (boom("save"), real.saveVaultRecord(r)) };
});
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => "ok",
}));

const { CryptoProvider, useCrypto } = await import("./CryptoContext");
let ctx: ReturnType<typeof useCrypto>;
const Grab = () => ((ctx = useCrypto()), null);
let root: Root;
const reset = () => {
  held.master.length = held.prf.length = held.wrap.length = held.signed.length = held.vault.length = 0;
};
const attempt = (fn: () => Promise<unknown>) => act(async () => void (await fn().catch(() => {})));
const zero = (list: Uint8Array[], n: number) => {
  expect(list).toHaveLength(n);
  for (const b of list) expect(Array.from(b)).toEqual(new Array(32).fill(0));
};

beforeEach(async () => {
  held.failAt = "";
  held.hasSignIn = false;
  reset();
  resetSignInMemory();
  sessionStorage.clear();
  await clear();
  vi.stubGlobal("fetch", async (url: string) => {
    const u = new URL(String(url));
    if (held.failAt === "register" && u.pathname === "/v1/register") return new Response("no", { status: 500 });
    if (u.pathname === "/v1/auth/challenge") {
      if (!held.hasSignIn) return new Response("{}", { status: 404 });
      const challenge = { nonce: "0xab", domain: u.host, chain_id: 100, expiry: 1893456000 };
      return new Response(JSON.stringify(challenge), { status: 200 });
    }
    if (u.pathname === "/v1/auth/login") {
      if (held.failAt === "sign-in") return new Response("{}", { status: 500 });
      return new Response(JSON.stringify({ access_token: "tra_stg_T1", expires_in: 86400 }), { status: 200 });
    }
    const sa = "0x" + "12".repeat(20);
    return new Response(JSON.stringify({ success: true, smart_account: sa, address: sa }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><CryptoProvider><Grab /></CryptoProvider></QueryClientProvider>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe.each([
  ["bootstrap", () => ctx.bootstrap({ mnemonic: A })],
  ["phrase recovery", () => ctx.unlockWithPhrase(A, { reEnrol: true })],
] as const)("%s zeroes masterPriv, prfSecret and the wrap secret", (_name, enter) => {
  it.each([
    // [fails at, masterPriv made, prf + wrap secrets made]
    ["", 1, 1],
    ["register", 1, 1],
    ["enrol", 1, 0],
    ["wrap", 1, 1],
    ["save", 1, 1],
  ] as const)("failing at: %s", async (failAt, master, secrets) => {
    held.failAt = failAt;
    await attempt(enter);
    expect(ctx.status).toBe(failAt ? "no-vault" : "unlocked");
    zero(held.master, master);
    zero(held.prf, secrets);
    zero(held.wrap, secrets);
  });

  it.each([
    ["", 1, 1],
    ["sign-in", 1, 1],
    ["enrol", 0, 0],
  ] as const)("wipes the owner key with sign-in too, failing at: %s", async (failAt, signed, secrets) => {
    held.hasSignIn = true;
    held.failAt = failAt;
    await attempt(enter);
    expect(ctx.status).toBe(failAt ? "no-vault" : "unlocked");
    zero(held.signed, signed);
    zero(held.master, 1);
    zero(held.prf, secrets);
    zero(held.wrap, secrets);
  });
});

it.each([
  ["bootstrap", () => ctx.bootstrap({ mnemonic: A })],
  ["phrase recovery", () => ctx.unlockWithPhrase(A, { reEnrol: true })],
] as const)("%s wipes the vault and tag keys when the sign-in fails", async (_name, enter) => {
  held.hasSignIn = true;
  held.failAt = "sign-in";
  await attempt(enter);
  zero(held.vault, 3);
});

it("passkey unlock wipes the vault and tag keys when the sign-in fails", async () => {
  held.hasSignIn = true;
  await attempt(() => ctx.bootstrap({ mnemonic: A }));
  await act(async () => ctx.lock());
  reset();
  held.failAt = "sign-in";
  await attempt(() => ctx.unlock());
  // vault, lsh, dedup and the owner key that signed; no auth key was unwrapped
  zero(held.vault, 4);
});

it.each(["", "sign-in"])("passkey unlock wipes the owner key it signs in with (failing at: %s)", async (failAt) => {
  held.hasSignIn = true;
  await attempt(() => ctx.bootstrap({ mnemonic: A }));
  await act(async () => ctx.lock());
  reset();
  held.failAt = failAt;
  await attempt(() => ctx.unlock());
  expect(ctx.status).toBe(failAt ? "locked" : "unlocked");
  zero(held.signed, 1);
  zero(held.prf, 1);
  zero(held.wrap, 1);
});

it("passkey unlock zeroes prfSecret, also when the record does not open", async () => {
  await attempt(() => ctx.bootstrap({ mnemonic: A }));
  await act(async () => ctx.lock());
  reset();
  await attempt(() => ctx.unlock());
  expect(ctx.status).toBe("unlocked");
  zero(held.prf, 1);
});

it.each([false, true])("a write zeroes prfSecret and the unwrapped master key (signer throws: %s)", async (throws) => {
  await attempt(() => ctx.bootstrap({ mnemonic: A }));
  reset();
  let key = new Uint8Array();
  await attempt(() =>
    ctx.withMasterKey(async (k) => {
      key = k;
      expect(k.some((b) => b !== 0)).toBe(true);
      if (throws) throw new Error("signer");
    }),
  );
  zero(held.prf, 1);
  zero([key], 1);
});
