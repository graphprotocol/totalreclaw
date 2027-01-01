// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { entries, clear, set } from "idb-keyval";
import type { AskPasskey } from "../lib/auth/passkey";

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

// The two ways a phrase enters the app; both must leave nothing behind.
describe.each([
  ["bootstrap", (ask?: AskPasskey) => ctx.bootstrap({ mnemonic: MNEMONIC, ask })],
  ["phrase recovery", (ask?: AskPasskey) => ctx.unlockWithPhrase(MNEMONIC, { reEnrol: true, ask })],
] as const)("%s", (_name, enter) => {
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
    const u = new URL(String(url));
    if (u.pathname === "/v1/auth/challenge") {
      const challenge = { nonce: "0xab", domain: u.host, chain_id: 100, expiry: 1893456000 };
      return new Response(JSON.stringify(challenge), { status: 200 });
    }
    if (u.pathname === "/v1/auth/login") {
      return new Response(JSON.stringify({ access_token: "tra_stg_T1", expires_in: 86400 }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ success: true, smart_account: "0x" + "12".repeat(20), address: "0x" + "12".repeat(20), user_id: "u" }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><CryptoProvider><Grab /></CryptoProvider></QueryClientProvider>));
  await act(async () => enter());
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
    "chain_id", "created_at", "credential_id", "smart_account", "v",
    "wrapped_auth_key", "wrapped_dedup_key", "wrapped_lsh_seed", "wrapped_master_key", "wrapped_vault_key",
  ]);
  expect(localStorage.length).toBe(0);
});

it("no /v1/escrow request and no phrase in any request", () => {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((r) => r.includes("/v1/escrow"))).toEqual([]);
  expect(bodies.join("\n")).not.toContain(MNEMONIC);
});

it("runs both passkey questions through the page's `ask`", async () => {
  await act(async () => ctx.forgetDevice());
  const asked = vi.fn();
  await act(async () => enter(<T,>(question: () => Promise<T>) => (asked(), question())));
  expect(asked).toHaveBeenCalledTimes(2);
});

it("a passkey unlock brings the search-tag keys back", async () => {
  const before = ctx.keys!.tagKeys!;
  const copy = { lshSeed: [...before.lshSeed], dedupKey: [...before.dedupKey] };
  await act(async () => ctx.lock());
  expect([...before.lshSeed, ...before.dedupKey].every((b) => b === 0)).toBe(true);
  await act(async () => ctx.unlock());
  expect([...ctx.keys!.tagKeys!.lshSeed]).toEqual(copy.lshSeed);
  expect([...ctx.keys!.tagKeys!.dedupKey]).toEqual(copy.dedupKey);
});

it("forget this device removes the record and the session that hold them", async () => {
  await act(async () => ctx.forgetDevice());
  expect(await entries()).toEqual([]);
  expect(sessionStorage.length).toBe(0);
});

it("a record of an earlier build unlocks without them", async () => {
  const [key, record] = (await entries())[0] as [string, Record<string, unknown>];
  const { wrapped_lsh_seed: _lsh, wrapped_dedup_key: _dedup, ...earlier } = record;
  await set(key, earlier);
  await act(async () => ctx.lock());
  await act(async () => ctx.unlock());
  expect(ctx.status).toBe("unlocked");
  expect(ctx.keys!.tagKeys).toBeUndefined();
});

it("later use (lock, passkey unlock, forget) makes no /v1/escrow request", async () => {
  await act(async () => ctx.lock());
  await act(async () => ctx.unlock());
  await act(async () => ctx.forgetDevice());
  expect(requests.filter((r) => r.includes("/v1/escrow"))).toEqual([]);
});
});

it("no source file mentions an escrow route", () => {
  const files = import.meta.glob("../**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const hits = Object.entries(files).filter(([f, src]) => !/\.test\.tsx?$/.test(f) && /\/v1\/escrow/.test(src));
  expect(Object.keys(files).length).toBeGreaterThan(50);
  expect(hits.map(([f]) => f)).toEqual([]);
});
