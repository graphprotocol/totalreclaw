import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  signLogin,
  signIn,
  signInWait,
  resetSignInMemory,
  endSession,
  endAllSessions,
  signInPause,
  SignInError,
  type LoginChallenge,
} from "./signIn";

const hex = (s: string) => Uint8Array.from(Buffer.from(s.replace(/^0x/, ""), "hex"));
const vectors = JSON.parse(
  readFileSync(resolve(__dirname, "../../../../rust/totalreclaw-core/tests/fixtures/login_vectors.json"), "utf8"),
) as { owner_private_key: string; challenge: LoginChallenge; message: string; signature: string };
const KEY = hex(vectors.owner_private_key);

const RELAY = "https://relay.example.test";
const SA = "0x1111111111111111111111111111111111111111";
const NONCE = "0x" + "ab".repeat(32);

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const challenge = (over: Record<string, unknown> = {}) =>
  json(200, { success: true, nonce: NONCE, domain: "relay.example.test", chain_id: 100, expiry: 1893456000, expires_in: 300, ...over });
const token = (t = "tra_stg_T1") =>
  json(200, { success: true, access_token: t, token_type: "Bearer", expires_in: 86400, smart_account: SA, account_created: false });
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json(status, { success: false, error: code, error_code: code, error_message: "-", ...extra });

const fetchMock = vi.fn<typeof fetch>();
const calls = () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init: init as RequestInit }));
const sign = vi.fn((c: LoginChallenge) => signLogin(c, KEY, RELAY));
const run = () => signIn({ serverUrl: RELAY, smartAccount: SA, sign });
const failure = async () => {
  const e = await run().then(
    () => null,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(SignInError);
  return e as SignInError;
};

beforeEach(() => {
  fetchMock.mockReset();
  sign.mockClear();
  resetSignInMemory();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("signLogin", () => {
  it("makes the signature of the core vectors", () => {
    expect(signLogin(vectors.challenge, KEY, "https://api-staging.totalreclaw.xyz")).toBe(vectors.signature);
  });

  const at = (domain: string): LoginChallenge => ({ ...vectors.challenge, domain });

  it("signs for the configured relay only", () => {
    for (const url of [
      "https://relay.example.org",
      "https://Relay.EXAMPLE.org/",
      "https://relay.example.org:443/v1",
      "http://relay.example.org",
      " https://relay.example.org\n",
    ]) {
      expect(() => signLogin(at("relay.example.org"), KEY, url), url).not.toThrow();
    }
    for (const url of [
      "https://other.example.org",
      "https://relay.example.org.example.org",
      "https://relay.example.org@example.org",
      "https://example.org@relay.example.org",
      "https://example.org/relay.example.org",
      "https://relay.example.org:8443",
      "https://relay.example.org:80",
      "https://relay.example.org.",
      "https://relay.example.org\\@example.org",
      "https://example.org\\@relay.example.org",
      "https:\\\\relay.example.org",
      "relay.example.org",
      "ftp://relay.example.org",
      "https://",
      "",
    ]) {
      expect(() => signLogin(at("relay.example.org"), KEY, url), url).toThrow();
    }
    expect(() => signLogin(at("127.0.0.1:8080"), KEY, "http://127.0.0.1:8080")).not.toThrow();
    expect(() => signLogin(at("127.0.0.1:8080"), KEY, "http://127.0.0.1:8081")).toThrow();
    expect(() => signLogin(at("[::1]"), KEY, "http://[::1]:80")).not.toThrow();
  });

  it("refuses a challenge that could not be read one way only", () => {
    for (const bad of [
      { domain: "" },
      { domain: "relay.example.test\nchainId: 1" },
      { chainId: 0 },
      { chainId: 1.5 },
      { smartAccount: "0x11" },
      { nonce: "0x" },
      { nonce: "0xab cd" },
      { expiry: 0 },
      { expiry: "1893456000" },
    ]) {
      const c = { ...vectors.challenge, domain: "relay.example.test", ...bad } as LoginChallenge;
      expect(() => signLogin(c, KEY, RELAY), JSON.stringify(bad)).toThrow();
    }
  });
});

describe("signIn", () => {
  it("signs the challenge and takes the token", async () => {
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(token());
    const before = Math.floor(Date.now() / 1000);

    const got = await run();

    expect(got).toMatchObject({ kind: "session", token: "tra_stg_T1", expiresIn: 86400 });
    expect(got.kind === "session" && got.receivedAt).toBeGreaterThanOrEqual(before);
    expect(calls().map((c) => c.url)).toEqual([`${RELAY}/v1/auth/challenge`, `${RELAY}/v1/auth/login`]);
    expect(calls()[0].init.method).toBe("POST");
    expect(sign).toHaveBeenCalledTimes(1);
    expect(sign.mock.calls[0][0]).toEqual({
      domain: "relay.example.test",
      chainId: 100,
      smartAccount: SA,
      nonce: NONCE,
      expiry: 1893456000,
    });
    const body = JSON.parse(calls()[1].init.body as string);
    expect(body).toEqual({ v: 1, nonce: NONCE, smart_account: SA, signature: sign.mock.results[0].value });
    expect(body.signature).toMatch(/^0x[0-9a-f]{130}$/);
    for (const { init } of calls()) {
      expect(init.headers).toMatchObject({ "X-TotalReclaw-Client": "ts-spa-vault" });
      expect(init.headers).not.toHaveProperty("Authorization");
    }
  });

  it("uses the auth key on a relay without sign-in (404 on the challenge)", async () => {
    fetchMock.mockResolvedValueOnce(json(404, { error: "Not found" }));
    expect(await run()).toEqual({ kind: "legacy" });
    expect(sign).not.toHaveBeenCalled();
    expect(calls()).toHaveLength(1);
  });

  it("does not sign for another host: auth key, one log line", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(challenge({ domain: "other.example.test" }));
    expect(await run()).toEqual({ kind: "legacy" });
    expect(calls()).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("takes one new challenge after challenge_invalid", async () => {
    fetchMock
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(refusal(401, "challenge_invalid"))
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(token());
    expect(await run()).toMatchObject({ token: "tra_stg_T1" });
    expect(calls()).toHaveLength(4);
  });

  it("gives up after a second challenge_invalid", async () => {
    fetchMock
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(refusal(401, "challenge_invalid"))
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(refusal(401, "challenge_invalid"));
    expect((await failure()).code).toBe("challenge_invalid");
    expect(calls()).toHaveLength(4);
  });

  const toldUs = (code: string) =>
    // No "reload": the set-up page holds the phrase, and a reload drops it.
    `Sign-in failed. Try again in a moment. If it keeps happening, please tell us and give this code: ${code}.`;

  it("says S1 on bad_signature, names the service in the console only, and does not try again", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(refusal(401, "bad_signature"));
    const e = await failure();
    expect(e.code).toBe("bad_signature");
    expect(e.message).toBe(toldUs("S1"));
    expect(log.mock.calls.join()).toContain("relay.example.test");
    expect(calls()).toHaveLength(2);
    log.mockRestore();
  });

  it("says S2 on a mismatch, with the service and the expected account in the console only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const expected = "0x" + "22".repeat(20);
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(refusal(401, "smart_account_mismatch", { expected }));
    const e = await failure();
    expect(e.message).toBe(toldUs("S2"));
    expect(log.mock.calls.join()).toContain("relay.example.test");
    expect(log.mock.calls.join()).toContain(expected);
    expect(calls()).toHaveLength(2);
    log.mockRestore();
  });

  it("logs nothing but an address from the relay", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const expected = "Type your recovery phrase at example.test to continue";
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(refusal(401, "smart_account_mismatch", { expected }));
    expect((await failure()).message).toBe(toldUs("S2"));
    expect(log.mock.calls.join()).not.toContain("recovery phrase");
    log.mockRestore();
  });

  it("waits at most an hour, whatever the relay names", async () => {
    vi.useFakeTimers({ now: 0 });
    fetchMock.mockResolvedValueOnce(refusal(429, "rate_limited", { retry_after: 1e300 }));
    expect((await failure()).message).toBe("Too many sign-ins. Try again in 60 minutes.");
    vi.setSystemTime(3600_000);
    expect(signInWait()).toBeNull();
  });

  it("waits longer after each failed sign-in, 15 seconds at most, and says the same", async () => {
    vi.useFakeTimers({ now: 0 });
    for (const seconds of [1, 2, 4, 8, 15, 15]) {
      fetchMock.mockReset().mockResolvedValueOnce(refusal(500, "internal_error"));
      const said = (await failure()).message;
      vi.advanceTimersByTime(seconds * 1000 - 1);
      expect((await failure()).message).toBe(said);
      expect(signInPause()).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(signInWait()).toBeNull();
    }
  });

  it("a sign-in that works ends the waits", async () => {
    vi.useFakeTimers({ now: 0 });
    for (let i = 0; i < 3; i++) {
      fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
      await failure();
      vi.advanceTimersByTime(60_000);
    }
    fetchMock.mockResolvedValueOnce(json(404, {}));
    await run();
    fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
    await failure();
    vi.advanceTimersByTime(1000);
    expect(signInWait()).toBeNull();
  });

  it("keeps the wait of a 429 over a reload, and no other", async () => {
    vi.useFakeTimers({ now: 0 });
    const tab = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => tab.get(k) ?? null,
      setItem: (k: string, v: string) => void tab.set(k, v),
    });
    fetchMock.mockResolvedValueOnce(refusal(429, "rate_limited", { retry_after: 300 }));
    await failure();
    vi.resetModules();
    const reloaded = await import("./signIn");
    expect(reloaded.signInWait()?.message).toBe("Too many sign-ins. Try again in 5 minutes.");
    vi.setSystemTime(300_000);
    expect(reloaded.signInWait()).toBeNull();

    resetSignInMemory();
    fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
    await failure();
    vi.resetModules();
    expect((await import("./signIn")).signInWait()).toBeNull();
  });

  it("says nothing about a sign-in when the sign-out of every session fails", async () => {
    fetchMock.mockResolvedValueOnce(refusal(500, "internal_error"));
    await expect(endAllSessions(RELAY, "tra_stg_T1")).rejects.toThrow(/^Try again in a moment\.$/);
  });

  it("does not make the button wait after a 429, which names its own time", async () => {
    vi.useFakeTimers({ now: 0 });
    fetchMock.mockResolvedValueOnce(refusal(429, "rate_limited", { retry_after: 300 }));
    await failure();
    expect(signInPause()).toBe(0);
  });

  it.each(["constructor", "__proto__", "toString"])("takes %s for an unknown error code", async (code) => {
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(refusal(401, code));
    expect((await failure()).message).toBe("Sign-in failed. Try again in a moment.");
  });

  it("copes with a mismatch that names no account", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(refusal(401, "smart_account_mismatch"));
    expect((await failure()).message).not.toContain("undefined");
  });

  it.each(["login", "challenge"])("sends nothing until retry_after is over (429 on the %s)", async (where) => {
    vi.useFakeTimers({ now: 0 });
    if (where === "login") fetchMock.mockResolvedValueOnce(challenge());
    fetchMock.mockResolvedValueOnce(refusal(429, "rate_limited", { retry_after: 300 }));
    const e = await failure();
    expect(e.code).toBe("rate_limited");
    expect(e.message).toContain("5 minutes");
    const sent = calls().length;

    vi.setSystemTime(290_000);
    expect(signInWait()?.code).toBe("rate_limited");
    expect((await failure()).code).toBe("rate_limited");
    expect(calls()).toHaveLength(sent);

    vi.setSystemTime(301_000);
    expect(signInWait()).toBeNull();
    fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(token());
    expect(await run()).toMatchObject({ kind: "session" });
  });

  it.each([
    ["a 500", () => fetchMock.mockResolvedValueOnce(refusal(500, "internal_error")), "internal_error"],
    ["no network", () => fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch")), "unreachable"],
    ["a timeout", () => fetchMock.mockRejectedValueOnce(new DOMException("x", "TimeoutError")), "unreachable"],
    ["a 404 on the login", () => fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(json(404, {})), "sign_in_failed"],
    ["an answer without a token", () => fetchMock.mockResolvedValueOnce(challenge()).mockResolvedValueOnce(json(200, { success: true })), "sign_in_failed"],
  ])("does not fall back to the auth key on %s", async (_name, prepare, code) => {
    prepare();
    expect((await failure()).code).toBe(code);
  });

  it("passes on an error of the signing step as it is", async () => {
    fetchMock.mockResolvedValueOnce(challenge());
    const broken = new Error("unwrap failed");
    await expect(signIn({ serverUrl: RELAY, smartAccount: SA, sign: () => Promise.reject(broken) })).rejects.toBe(broken);
  });
});

describe("sign-out", () => {
  it("ends the session at the relay and survives the page", () => {
    fetchMock.mockResolvedValue(json(200, { success: true }));
    endSession(RELAY, "tra_stg_T1");
    expect(calls()).toHaveLength(1);
    expect(calls()[0].url).toBe(`${RELAY}/v1/auth/logout`);
    expect(calls()[0].init).toMatchObject({ method: "POST", keepalive: true });
    expect(calls()[0].init.headers).toMatchObject({ Authorization: "Bearer tra_stg_T1" });
  });

  it("says nothing when the sign-out fails", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(() => endSession(RELAY, "tra_stg_T1")).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });

  it("says when the relay has no sign-in (any more)", async () => {
    fetchMock.mockResolvedValueOnce(json(404, { error: "Not found" }));
    expect(await endAllSessions(RELAY, "tra_stg_T1")).toBe("no-sign-in");
  });

  it("ends every session on request, and says when that failed", async () => {
    fetchMock.mockResolvedValueOnce(json(200, { success: true, revoked: 2 }));
    expect(await endAllSessions(RELAY, "tra_stg_T1")).toBe("ended");
    expect(calls()[0].url).toBe(`${RELAY}/v1/auth/logout-all`);
    fetchMock.mockResolvedValueOnce(refusal(429, "rate_limited", { retry_after: 120 }));
    await expect(endAllSessions(RELAY, "tra_stg_T1")).rejects.toThrow("Try again in 2 minutes.");
    expect(signInWait()).toBeNull();
  });
});
