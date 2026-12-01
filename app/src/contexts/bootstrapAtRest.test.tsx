// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { entries, clear } from "idb-keyval";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MNEMONIC = "legal winner thank year wave sausage worth useful legal winner thank yellow";
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  enrolPasskey: async () => ({ credentialId: new Uint8Array(16).fill(7) }),
  getPrfSecret: async () => ({ credentialId: new Uint8Array(16).fill(7), prfSecret: new Uint8Array(32).fill(9) }),
}));
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => "ok",
}));

const { CryptoProvider, useCrypto } = await import("./CryptoContext");
type Ctx = ReturnType<typeof useCrypto>;
let ctx: Ctx;
const Grab = () => ((ctx = useCrypto()), null);

let root: Root;
const requests: string[] = [];
const bodies: string[] = [];

beforeEach(async () => {
  requests.length = bodies.length = 0;
  localStorage.clear();
  sessionStorage.clear();
  await clear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    requests.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
    if (init?.body) bodies.push(String(init.body));
    return new Response(
      JSON.stringify({ success: true, smart_account: "0x" + "12".repeat(20), address: "0x" + "12".repeat(20), user_id: "u", escrow_id: "e" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><CryptoProvider><Grab /></CryptoProvider></QueryClientProvider>));
  await act(async () => ctx.bootstrap({ mnemonic: MNEMONIC }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

/** Every string and byte array reachable from a stored value, as text. */
function flatten(v: unknown): string {
  if (v instanceof Uint8Array || Array.isArray(v)) {
    const arr = Array.from(v as ArrayLike<unknown>);
    return arr.every((x) => typeof x === "number") ? new TextDecoder().decode(new Uint8Array(arr as number[])) : arr.map(flatten).join("\n");
  }
  if (typeof v === "string") {
    let plain = "";
    try {
      plain = flatten([...atob(v.replace(/-/g, "+").replace(/_/g, "/"))].map((c) => c.charCodeAt(0)));
    } catch { /* not base64 */ }
    const hex = /^([0-9a-f]{2})+$/i.test(v) ? flatten(v.match(/../g)!.map((h) => parseInt(h, 16))) : "";
    return [v, plain, hex].join("\n");
  }
  if (v && typeof v === "object") return Object.values(v).map(flatten).join("\n");
  return String(v);
}
const storage = (s: Storage) => Object.keys(s).map((k) => k + "\n" + flatten(s.getItem(k))).join("\n");

it("the vault record is stored, so the checks below look at a real result", async () => {
  expect(await entries()).toHaveLength(1);
  expect(ctx.status).toBe("unlocked");
  expect(sessionStorage.length).toBeGreaterThan(0);
});

it("no mnemonic in localStorage, sessionStorage or the IndexedDB record", async () => {
  expect(storage(localStorage)).not.toContain(MNEMONIC);
  expect(storage(sessionStorage)).not.toContain(MNEMONIC);
  expect(flatten(await entries())).not.toContain(MNEMONIC);
  // An added field is a place a phrase (even a wrapped one) could hide.
  expect(Object.keys((await entries())[0][1] as object).sort()).toEqual([
    "chain_id", "created_at", "credential_id", "smart_account", "v", "wrapped_auth_key", "wrapped_master_key", "wrapped_vault_key",
  ]);
  expect(localStorage.length).toBe(0);
});

it("no /v1/escrow request and no phrase in any request during bootstrap", () => {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((r) => r.includes("/v1/escrow"))).toEqual([]);
  expect(bodies.join("\n")).not.toContain(MNEMONIC);
});
