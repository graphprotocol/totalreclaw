// @vitest-environment jsdom
/**
 * Sign-in rides on the passkey and phrase steps that exist: one assertion at
 * unlock, none on a reload, and no owner key or auth key left behind.
 */
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const passkey = vi.hoisted(() => ({
  enrolPasskey: vi.fn(),
  getPrfSecret: vi.fn(),
  ownerKeys: [] as Uint8Array[],
  /** The requests that had left when each passkey prompt came. */
  before: [] as string[][],
}));
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  enrolPasskey: passkey.enrolPasskey,
  getPrfSecret: passkey.getPrfSecret,
}));
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => "ok",
}));
// Keeps a reference to every owner-key buffer, to see that each is wiped.
vi.mock("../lib/crypto", async (orig) => {
  const real = await orig<typeof import("../lib/crypto")>();
  return {
    ...real,
    deriveEoaPrivateKey: async (m: string) => {
      const key = await real.deriveEoaPrivateKey(m);
      passkey.ownerKeys.push(key);
      return key;
    },
  };
});

const { CryptoProvider, useCrypto } = await import("./CryptoContext");
const { deriveEoaPrivateKey } = await import("../lib/crypto");
const { signLogin, resetSignInMemory } = await import("../lib/auth/signIn");
const { getAccount } = await import("../lib/api");
const { loadVaultRecord, clearLocalRecords } = await import("../lib/vault/idb");

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SA = "0x2222222222222222222222222222222222222222";
const SESSION = "totalreclaw-spa:session:v2";

// ── A relay that has sign-in, or not ────────────────────────────────────────
const relay = {
  hasSignIn: true,
  tokens: 0,
  loginAnswer: null as null | { status: number; body: unknown },
  dataStatus: 200,
  dataBody: { error_code: "token_revoked" } as Record<string, string>,
  log: [] as { path: string; authorization?: string; body?: Record<string, unknown>; url: string }[],
};
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const relayFetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const headers = (init.headers ?? {}) as Record<string, string>;
  relay.log.push({
    url: url.origin,
    path: url.pathname,
    authorization: headers.Authorization,
    body: init.body ? JSON.parse(init.body as string) : undefined,
  });
  switch (url.pathname) {
    case "/v1/smart-account":
      return reply(200, { smart_account: SA });
    case "/v1/register":
      return reply(200, { success: true });
    case "/v1/auth/challenge":
      return relay.hasSignIn
        ? reply(200, { success: true, nonce: "0x" + "cd".repeat(32), domain: url.host, chain_id: 100, expiry: 1893456000, expires_in: 300 })
        : reply(404, { error: "Not found" });
    case "/v1/auth/login":
      if (relay.loginAnswer) return reply(relay.loginAnswer.status, relay.loginAnswer.body);
      return reply(200, { success: true, access_token: `tra_stg_T${++relay.tokens}`, expires_in: 86400 });
    case "/v1/auth/logout":
      return reply(200, { success: true });
    case "/v1/auth/logout-all":
      return relay.hasSignIn ? reply(200, { success: true, revoked: 1 }) : reply(404, { error: "Not found" });
    default:
      return relay.dataStatus === 200
        ? reply(200, { tier: "free" })
        : reply(relay.dataStatus, relay.dataBody);
  }
};
const sent = (path: string) => relay.log.filter((r) => r.path === path);

// ── The provider ────────────────────────────────────────────────────────────
let ctx: ReturnType<typeof useCrypto>;
let root: Root | null = null;
function Probe() {
  ctx = useCrypto();
  return null;
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
/** A page load: a new React tree over the same storage. */
async function load() {
  if (root) act(() => root!.unmount());
  root = createRoot(document.createElement("div"));
  await act(async () =>
    root!.render(
      <QueryClientProvider client={new QueryClient()}>
        <CryptoProvider>
          <Probe />
        </CryptoProvider>
      </QueryClientProvider>,
    ),
  );
  await settle();
}
const run = async (fn: () => Promise<unknown>) => {
  let failure: unknown;
  await act(async () => {
    await fn().catch((e) => (failure = e));
  });
  return failure as Error | undefined;
};
const stored = () => JSON.parse(sessionStorage.getItem(SESSION)!);
const vault = () => ctx.bootstrap({ mnemonic: PHRASE });
/** A set-up device, locked, with the request log empty. */
async function lockedDevice() {
  await load();
  expect(await run(vault)).toBeUndefined();
  await run(async () => ctx.lock());
  relay.log.length = 0;
  passkey.getPrfSecret.mockClear();
  passkey.enrolPasskey.mockClear();
}

const paths = () => relay.log.map((r) => r.path);
beforeEach(async () => {
  passkey.before.length = 0;
  Object.assign(relay, { hasSignIn: true, tokens: 0, loginAnswer: null, dataStatus: 200, dataBody: { error_code: "token_revoked" }, log: [] });
  passkey.ownerKeys.length = 0;
  passkey.enrolPasskey.mockReset().mockImplementation(async () => {
    passkey.before.push(paths());
    return { credentialId: new Uint8Array(16).fill(9) };
  });
  passkey.getPrfSecret.mockReset().mockImplementation(async () => {
    passkey.before.push(paths());
    return { prfSecret: new Uint8Array(32).fill(7) };
  });
  resetSignInMemory();
  sessionStorage.clear();
  await clearLocalRecords();
  vi.stubGlobal("fetch", vi.fn(relayFetch));
});
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("signed in", () => {
  it("unlock makes exactly one assertion, signs in, and does not register", async () => {
    await lockedDevice();
    expect(await run(() => ctx.unlock())).toBeUndefined();

    expect(ctx.status).toBe("unlocked");
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    expect(passkey.enrolPasskey).not.toHaveBeenCalled();
    expect(sent("/v1/auth/challenge")).toHaveLength(1);
    expect(sent("/v1/auth/login")).toHaveLength(1);
    expect(sent("/v1/register")).toHaveLength(0);
    expect(ctx.keys).toMatchObject({ bearer: "tra_stg_T2", signIn: { expiresIn: 86400 } });
  });

  it("signs with the owner key of the vault", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    const { url, body } = sent("/v1/auth/login")[0];
    const expected = signLogin(
      { domain: new URL(url).host, chainId: 100, smartAccount: SA, nonce: "0x" + "cd".repeat(32), expiry: 1893456000 },
      await deriveEoaPrivateKey(PHRASE),
      url,
    );
    expect(body).toMatchObject({ v: 1, smart_account: SA, signature: expected });
  });

  it("wipes the owner key that set-up derived", async () => {
    await load();
    await run(vault);
    expect(passkey.ownerKeys).toHaveLength(1);
    expect(passkey.ownerKeys[0].every((b) => b === 0)).toBe(true);
  });

  it("keeps the token in the tab's storage and no auth key", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    expect(stored()).toMatchObject({ v: 2, access_token: "tra_stg_T2", expires_in: 86400 });
    expect(stored()).not.toHaveProperty("auth_key");
    expect(stored()).not.toHaveProperty("authKey");
  });

  it("a reload needs no prompt and no new sign-in, and does not move the 8 hours", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    const rec = stored();
    rec.unlocked_at -= 7 * 3600;
    sessionStorage.setItem(SESSION, JSON.stringify(rec));
    passkey.getPrfSecret.mockClear();
    relay.log.length = 0;

    await load();

    expect(ctx.status).toBe("unlocked");
    expect(passkey.getPrfSecret).not.toHaveBeenCalled();
    expect(relay.log).toHaveLength(0);
    expect(stored().unlocked_at).toBe(rec.unlocked_at);
    expect(ctx.keys).toMatchObject({ bearer: "tra_stg_T2" });
  });

  it("set-up signs in once and creates no account by register", async () => {
    await load();
    expect(await run(vault)).toBeUndefined();
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    expect(sent("/v1/auth/login")).toHaveLength(1);
    expect(sent("/v1/register")).toHaveLength(0);
    expect(ctx.keys?.bearer).toBe("tra_stg_T1");
  });

  it("phrase sign-in signs in with one assertion", async () => {
    await lockedDevice();
    expect(await run(() => ctx.unlockWithPhrase(PHRASE, { reEnrol: true }))).toBeUndefined();
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    expect(sent("/v1/auth/login")).toHaveLength(1);
    expect(sent("/v1/register")).toHaveLength(0);
    expect(passkey.ownerKeys.every((k) => k.every((b) => b === 0))).toBe(true);
  });

  it("Lock signs out", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    await run(async () => ctx.lock());
    expect(sent("/v1/auth/logout")).toEqual([expect.objectContaining({ authorization: "Bearer tra_stg_T2" })]);
    expect(sessionStorage.getItem(SESSION)).toBeNull();
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toBeNull();
  });

  it("Forget this device signs out", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    await run(() => ctx.forgetDevice());
    expect(sent("/v1/auth/logout")).toHaveLength(1);
    expect(ctx.status).toBe("no-vault");
    expect(await loadVaultRecord()).toBeNull();
  });

  it("the idle lock signs out and says why", async () => {
    await lockedDevice();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await act(async () => {
      await ctx.unlock();
    });
    await act(async () => {
      vi.advanceTimersByTime(30 * 60 * 1000);
    });
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/30 minutes/);
    expect(sent("/v1/auth/logout")).toHaveLength(1);
  });

  it("Sign out everywhere ends every session and locks", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    expect(await run(() => ctx.signOutEverywhere())).toBeUndefined();
    expect(sent("/v1/auth/logout-all")).toEqual([expect.objectContaining({ authorization: "Bearer tra_stg_T2" })]);
    expect(sent("/v1/auth/logout")).toHaveLength(0);
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/Every session/);
  });

  it("a token the relay no longer takes locks the vault and says why", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    relay.dataStatus = 401;
    expect(await run(() => getAccount(ctx.keys!))).toBeInstanceOf(Error);
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/session was ended/);
    expect(sessionStorage.getItem(SESSION)).toBeNull();
    expect(sent("/v1/auth/challenge")).toHaveLength(1);
  });

  it("a late refusal of an earlier token leaves the new session alone", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    const old = ctx.keys!;
    await run(async () => ctx.lock());
    await run(() => ctx.unlock());
    relay.dataStatus = 401;
    await run(() => getAccount(old));
    expect(ctx.status).toBe("unlocked");
  });

  it.each([
    ["8 hours", (r: Record<string, number>) => (r.unlocked_at -= 8 * 3600 + 1), /8 hours/, 1],
    ["the token's lifetime", (r: Record<string, number>) => (r.token_received_at -= 86400), /ran out/, 0],
  ])("after %s a reload shows the locked screen with the reason", async (_n, age, why, signOuts) => {
    await lockedDevice();
    await run(() => ctx.unlock());
    const rec = stored();
    age(rec);
    sessionStorage.setItem(SESSION, JSON.stringify(rec));
    relay.log.length = 0;
    await load();
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(why);
    expect(sent("/v1/auth/logout")).toHaveLength(signOuts);
    await run(() => ctx.unlock());
    expect(ctx.endedReason).toBeNull();
  });

  it("a session of the earlier app is locked once", async () => {
    await lockedDevice();
    sessionStorage.setItem("totalreclaw-spa:session:v1", JSON.stringify({ v: 1, authKeyHex: "11".repeat(32) }));
    await load();
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/updated/);
    expect(sessionStorage.getItem("totalreclaw-spa:session:v1")).toBeNull();
  });
});

describe("a sign-in that does not work", () => {
  it.each([
    [401, { error_code: "bad_signature" }],
    [401, { error_code: "smart_account_mismatch" }],
    [500, { error_code: "internal_error" }],
  ])("leaves the vault locked and sends no auth key (%i %j)", async (status, body) => {
    await lockedDevice();
    relay.loginAnswer = { status, body };
    expect((await run(() => ctx.unlock()))?.name).toBe("SignInError");
    expect(ctx.status).toBe("locked");
    expect(sessionStorage.getItem(SESSION)).toBeNull();
    expect(sent("/v1/register")).toHaveLength(0);
    expect(relay.log.every((r) => !r.authorization)).toBe(true);
  });

  it("set-up stores nothing", async () => {
    await load();
    relay.loginAnswer = { status: 500, body: {} };
    expect((await run(vault))?.name).toBe("SignInError");
    expect(await loadVaultRecord()).toBeNull();
    expect(passkey.ownerKeys[0].every((b) => b === 0)).toBe(true);
  });

  it("a set-up that stops after the sign-in signs out", async () => {
    await load();
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new Error("idb down");
    });
    expect((await run(vault))?.message).toMatch(/idb down/);
    put.mockRestore();
    expect(sent("/v1/auth/logout")).toEqual([expect.objectContaining({ authorization: "Bearer tra_stg_T1" })]);
  });

  it("after a 429 the next unlock asks for no passkey", async () => {
    await lockedDevice();
    relay.loginAnswer = { status: 429, body: { error_code: "rate_limited", retry_after: 600 } };
    await run(() => ctx.unlock());
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    expect((await run(() => ctx.unlock()))?.message).toMatch(/10 minutes/);
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
  });
});

describe("right after a failed sign-in", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a second try shows the same sentence and asks for no passkey", async () => {
    await lockedDevice();
    relay.loginAnswer = { status: 500, body: {} };
    const first = await run(() => ctx.unlock());
    const prompts = passkey.getPrfSecret.mock.calls.length;
    expect((await run(() => ctx.unlock()))?.message).toBe(first?.message);
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(prompts);

    relay.loginAnswer = null;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2000);
    expect(await run(() => ctx.unlock())).toBeUndefined();
    expect(ctx.status).toBe("unlocked");
  });
});

// Safari wants the passkey prompt right after the click, so no sign-in request
// goes before it. (At set-up and phrase sign-in the account address is asked
// first, as it was before.)
describe.each([true, false])("the passkey prompt comes first (relay with sign-in: %s)", (hasSignIn) => {
  beforeEach(() => {
    relay.hasSignIn = hasSignIn;
  });

  it("unlock sends nothing before the prompt", async () => {
    await lockedDevice();
    passkey.before.length = 0;
    await run(() => ctx.unlock());
    expect(passkey.before).toEqual([[]]);
  });

  it.each([
    ["set-up", () => ctx.bootstrap({ mnemonic: PHRASE })],
    ["phrase sign-in", () => ctx.unlockWithPhrase(PHRASE, { reEnrol: true })],
  ])("%s", async (_name, enter) => {
    await load();
    relay.log.length = 0;
    expect(await run(enter)).toBeUndefined();
    expect(passkey.before).toEqual([["/v1/smart-account"], ["/v1/smart-account"]]);
  });
});

describe("the 30 minutes and the 8 hours in an open tab", () => {
  const HOUR = 3_600_000;
  const at = async (ms: number, event: Event) => {
    vi.spyOn(Date, "now").mockReturnValue(ms);
    await act(async () => void (event.type === "visibilitychange" ? document : window).dispatchEvent(event));
  };
  async function unlocked() {
    await lockedDevice();
    await run(() => ctx.unlock());
    return Date.now();
  }
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["visibilitychange", 0.6, /30 minutes/],
    ["pointerdown", 1, /30 minutes/],
    ["keydown", 9, /8 hours/],
    ["visibilitychange", 23, /8 hours/],
  ])("after a sleep, %s after %s h locks and signs out", async (type, hours, why) => {
    const start = await unlocked();
    await at(start + hours * HOUR, new Event(type));
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(why);
    expect(sent("/v1/auth/logout")).toHaveLength(1);
  });

  it("after a sleep in a tab that stays in view, locks within a minute", async () => {
    await lockedDevice();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await act(async () => {
      await ctx.unlock();
    });
    // The clock moves, the timers do not, and nothing is clicked.
    vi.setSystemTime(Date.now() + HOUR);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/30 minutes/);
  });

  it("a reload after 30 minutes without use finds the vault locked", async () => {
    await unlocked();
    const rec = stored();
    sessionStorage.setItem(SESSION, JSON.stringify({ ...rec, used_at: rec.used_at - 31 * 60 }));
    await load();
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/30 minutes/);
    expect(sent("/v1/auth/logout")).toHaveLength(1);
  });

  it("a tab in use stays open, and locks at 8 hours", async () => {
    const start = await unlocked();
    for (let minutes = 20; minutes < 8 * 60; minutes += 20) await at(start + minutes * 60_000, new Event("pointerdown"));
    expect(ctx.status).toBe("unlocked");
    await at(start + 8 * HOUR + 1000, new Event("pointerdown"));
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/8 hours/);
  });

  it("after a reload the 8 hours still count from the unlock", async () => {
    const start = await unlocked();
    const rec = stored();
    rec.unlocked_at -= 7 * 3600;
    sessionStorage.setItem(SESSION, JSON.stringify(rec));
    await load();
    await at(start + HOUR + 2000, new Event("pointerdown"));
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/8 hours/);
  });
});

describe("a tab on the auth key that hears that it is too old", () => {
  const tooOld = { dataStatus: 401, dataBody: { error_code: "legacy_auth_disabled" } };

  it("is locked once; the next unlock signs in", async () => {
    relay.hasSignIn = false;
    await lockedDevice();
    await run(() => ctx.unlock());
    Object.assign(relay, tooOld);
    await run(() => getAccount(ctx.keys!));
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/session was ended/);
    Object.assign(relay, { hasSignIn: true, dataStatus: 200 });
    await run(() => ctx.unlock());
    expect(ctx.keys?.signIn).toBeDefined();
  });

  it("stays open the second time, so that the request's own text is read", async () => {
    relay.hasSignIn = false;
    await lockedDevice();
    await run(() => ctx.unlock());
    Object.assign(relay, tooOld);
    await run(() => getAccount(ctx.keys!));
    await run(() => ctx.unlock());
    expect((await run(() => getAccount(ctx.keys!)))?.message).toMatch(/too old/);
    expect(ctx.status).toBe("unlocked");
  });
});

describe("a relay without sign-in (404)", () => {
  beforeEach(() => {
    relay.hasSignIn = false;
  });
  const authKey = () => sent("/v1/billing/status")[0].authorization;

  it("works as before for the whole tab: register, auth key, reload without a prompt", async () => {
    await lockedDevice();
    expect(await run(() => ctx.unlock())).toBeUndefined();
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    expect(sent("/v1/register")).toHaveLength(1);
    const bearer = ctx.keys!.bearer;
    expect(bearer).toMatch(/^[0-9a-f]{64}$/);
    expect(ctx.keys?.signIn).toBeUndefined();
    expect(stored()).toMatchObject({ auth_key: bearer });

    passkey.getPrfSecret.mockClear();
    await load();
    expect(passkey.getPrfSecret).not.toHaveBeenCalled();
    await run(() => getAccount(ctx.keys!));
    expect(authKey()).toBe(`Bearer ${bearer}`);
  });

  it("set-up registers, and Lock has nothing to sign out", async () => {
    await load();
    expect(await run(vault)).toBeUndefined();
    expect(sent("/v1/register")).toHaveLength(1);
    await run(async () => ctx.lock());
    expect(sent("/v1/auth/logout")).toHaveLength(0);
  });

  it("a relay that went back while signed in: locked once, then the auth key", async () => {
    relay.hasSignIn = true;
    await lockedDevice();
    await run(() => ctx.unlock());
    // The older relay takes no token: 401 without a code, and no sign-in routes.
    Object.assign(relay, { hasSignIn: false, dataStatus: 401, dataBody: { error: "Invalid auth key format" } });
    await run(() => getAccount(ctx.keys!));
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/session was ended/);

    relay.dataStatus = 200;
    relay.log.length = 0;
    passkey.getPrfSecret.mockClear();
    expect(await run(() => ctx.unlock())).toBeUndefined();
    expect(passkey.getPrfSecret).toHaveBeenCalledTimes(1);
    await run(() => getAccount(ctx.keys!));
    expect(ctx.status).toBe("unlocked");
    expect(authKey()).toMatch(/^Bearer [0-9a-f]{64}$/);
  });

  it("Sign out everywhere on such a relay locks and says that it did not happen", async () => {
    relay.hasSignIn = true;
    await lockedDevice();
    await run(() => ctx.unlock());
    relay.hasSignIn = false;
    expect(await run(() => ctx.signOutEverywhere())).toBeUndefined();
    expect(ctx.status).toBe("locked");
    expect(ctx.endedReason).toMatch(/Couldn’t sign out everywhere/);
  });

  it("asks again at the next unlock, so a relay that gained sign-in is used", async () => {
    await lockedDevice();
    await run(() => ctx.unlock());
    await run(async () => ctx.lock());
    relay.hasSignIn = true;
    await run(() => ctx.unlock());
    expect(ctx.keys?.signIn).toBeDefined();
    expect(stored()).not.toHaveProperty("auth_key");
  });
});
