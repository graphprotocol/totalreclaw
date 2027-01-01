// @vitest-environment jsdom
/**
 * The connect page against the test stand-in: nothing is asked before the
 * server is checked, the stand-in gets a bundle that core accepts, and every
 * refusal sends nothing. The phrase is the public BIP-39 test vector.
 */
import "fake-indexeddb/auto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The words of usePasskeyPress, which is in every build and so keeps its own. */
const ONE_MORE = "The passkey step did not open, or it was closed. Press the button to go on.";

const h = vi.hoisted(() => {
  vi.stubEnv("VITE_SERVER_URL", "https://api-staging.totalreclaw.xyz");
  return { support: "ok" as string, getPrfSecret: vi.fn(), enrolPasskey: vi.fn(), addServerKey: vi.fn() };
});

vi.mock("../lib/wasm", () => import("../lib/connect/core-wasm.test-util"));
vi.mock("../lib/connect/grantKey", () => ({ addServerKey: h.addServerKey }));
vi.mock("../lib/connect/dcap", () => ({
  verifyQuote: vi.fn(),
  fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })),
}));
vi.mock("../lib/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/passkey")>()),
  getPrfSecret: h.getPrfSecret,
  enrolPasskey: h.enrolPasskey,
}));
vi.mock("../lib/auth/prf-support", async (orig) => ({
  ...(await orig<typeof import("../lib/auth/prf-support")>()),
  assessPasskeySupport: async () => h.support,
}));

import { ConnectPage } from "./ConnectPage";
import { CryptoProvider } from "../contexts/CryptoContext";
import { PrfUnsupportedError } from "../lib/auth/passkey";
import * as T from "../lib/connect/texts";
import { ownerOfAdmission } from "../lib/connect/admission.test-util";
import { verifyQuote } from "../lib/connect/dcap";
import { STAGING_PROFILE } from "../lib/connect/config";
import {
  buildMockEnclave,
  MOCK_CONTINUE_TOKEN,
  MOCK_CS,
  MOCK_HOST,
  MOCK_ACCOUNT,
  MOCK_PROFILE,
  stubEnclaveFetch,
  type MockServer,
} from "../lib/connect/mock-enclave.test-util";
import { loadCore } from "../lib/wasm";
import { deriveEoaPrivateKey, deriveSessionKeys } from "../lib/crypto";
import { resetSignInMemory } from "../lib/auth/signIn";
import { wrapKey, deriveMasterWrapSecret } from "../lib/auth/wrap";
import { saveVaultRecord, clearLocalRecords, hasAnyVault, type VaultRecord } from "../lib/vault/idb";
import { b64urlEncode } from "../lib/base64url";

const PHRASE = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const ACCOUNT = MOCK_ACCOUNT;
const OTHER_ACCOUNT = "0x1111111111111111111111111111111111111111";
const LINK = `#cs=${MOCK_CS}&host=${MOCK_HOST}`;
const RELAY = "https://api-staging.totalreclaw.xyz";
const PRF = () => new Uint8Array(32).fill(9);

const mock = buildMockEnclave();
let root: Root;
let host: HTMLDivElement;
let server: MockServer;
let goTo: ReturnType<typeof vi.fn>;

interface Relay {
  memories?: number;
  down?: boolean;
  /** What the relay says the account is. */
  account?: string;
}

function relay(opts: Relay) {
  return (url: string) => {
    if (opts.down) return Promise.reject(new TypeError("Failed to fetch"));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.startsWith(`${RELAY}/v1/smart-account`)) return json({ smart_account: opts.account ?? ACCOUNT });
    if (url === `${RELAY}/v1/auth/challenge`) {
      return json({ domain: "api-staging.totalreclaw.xyz", chain_id: 100, nonce: "0xab", expiry: 4102444800 });
    }
    if (url === `${RELAY}/v1/auth/login`) return json({ access_token: "test-token", expires_in: 60 });
    if (url === `${RELAY}/v1/auth/logout`) return json({});
    if (url === `${RELAY}/v1/register`) return json({});
    if (url === `${RELAY}/v1/subgraph`) {
      return json({ data: { facts: Array.from({ length: opts.memories ?? 1 }, () => ({ id: "0x1" })) } });
    }
    return json({}, 404);
  };
}

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
async function until(text: string) {
  for (let i = 0; i < 100 && !host.textContent!.includes(text); i++) await settle();
  expect(host.textContent).toContain(text);
}
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
async function press(label: string) {
  expect(button(label), label).toBeDefined();
  await act(async () => button(label)!.click());
}
async function type(value: string) {
  const area = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const requests = (part: string) => server.calls.filter((c) => c.url.includes(part));
const completes = () => requests("/complete").length;

async function open(opts: {
  link?: string;
  profile?: typeof MOCK_PROFILE;
  relay?: Relay;
  server?: Parameters<typeof stubEnclaveFetch>[1];
} = {}) {
  server = stubEnclaveFetch(mock, { rest: relay(opts.relay ?? {}), ...opts.server });
  window.history.replaceState(null, "", `/connect${opts.link ?? LINK}`);
  await act(async () => root.render(app(opts.profile)));
}

const app = (profile: typeof MOCK_PROFILE = MOCK_PROFILE) => (
  <QueryClientProvider client={new QueryClient()}>
    <CryptoProvider>
      <ConnectPage profile={profile} goTo={goTo} />
    </CryptoProvider>
  </QueryClientProvider>
);

/** A vault as this app saves one, for the public phrase. */
async function saveVault(over: Partial<VaultRecord> = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ smart_account: ACCOUNT }))));
  const keys = await deriveSessionKeys(PHRASE, RELAY, 100);
  const ownerKey = await deriveEoaPrivateKey(PHRASE);
  const prf = PRF();
  await saveVaultRecord({
    v: 1,
    smart_account: ACCOUNT,
    chain_id: 100,
    credential_id: b64urlEncode(new Uint8Array([1, 2, 3])),
    wrapped_vault_key: wrapKey(keys.encryptionKey, prf),
    wrapped_auth_key: wrapKey(keys.authKey, prf),
    wrapped_lsh_seed: wrapKey(keys.tagKeys!.lshSeed, prf),
    wrapped_dedup_key: wrapKey(keys.tagKeys!.dedupKey, prf),
    wrapped_master_key: wrapKey(ownerKey, deriveMasterWrapSecret(prf)),
    created_at: Math.floor(Date.now() / 1000),
    ...over,
  });
}

async function coreBundle() {
  const core = await loadCore();
  return JSON.parse(core.deriveBundleFromMnemonic(PHRASE, 100n, "spa", ACCOUNT)) as Record<string, unknown>;
}
async function expectReceivedBundle() {
  expect(server.received).toHaveLength(1);
  const { provisioned_at: _a, ...got } = JSON.parse(server.received[0]);
  const { provisioned_at: _b, ...want } = await coreBundle();
  expect(got).toEqual(want);
}

beforeEach(async () => {
  resetSignInMemory();
  h.support = "ok";
  h.getPrfSecret.mockReset().mockImplementation(async () => ({ prfSecret: PRF() }));
  h.enrolPasskey.mockReset().mockResolvedValue({ credentialId: new Uint8Array([1, 2, 3]) });
  sessionStorage.clear();
  vi.mocked(verifyQuote).mockReset().mockResolvedValue({ ok: true, value: mock.quoteCheck });
  vi.spyOn(console, "error").mockImplementation(() => {});
  goTo = vi.fn();
  await clearLocalRecords();
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const CONTINUE = `https://${MOCK_HOST}/oauth/authorize/continue?cs=${MOCK_CS}&ct=${MOCK_CONTINUE_TOKEN}`;

describe("before anything is asked", () => {
  it("checks the server first and takes the link out of the address bar", async () => {
    let answer!: (r: Response) => void;
    server = stubEnclaveFetch(mock);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => (answer = r))));
    window.history.replaceState(null, "", `/connect${LINK}`);
    await act(async () => root.render(app()));
    expect(window.location.hash).toBe("");
    expect(host.textContent).toContain(T.CHECKING);
    expect(host.textContent).toContain(T.TITLE_BEFORE_CHECK);
    expect(host.querySelector("textarea")).toBeNull();
    expect(host.querySelector("button")).toBeNull();
    await act(async () => answer(new Response("down", { status: 502 })));
    await until(T.CHECK_FAILED);
  });

  it("shows what the assistant will be able to do, always", async () => {
    await open();
    await until(T.CONNECT);
    for (const s of [T.title("Grok"), T.whatItCanDo("Grok"), T.notEndToEnd("Grok"), T.onlyIfYouStarted("Grok"), T.howToEnd("Grok")]) {
      expect(host.textContent).toContain(s);
    }
    expect(h.getPrfSecret).not.toHaveBeenCalled();
    expect(requests(RELAY)).toHaveLength(0);
  });

  it.each([
    ["a link without a session", { link: "#host=x" }, T.DEAD_LINK],
    ["no link at all", { link: "" }, T.DEAD_LINK],
    ["a session the server does not have", { server: { attestation: () => new Response("", { status: 410 }) } }, T.DEAD_LINK],
    ["a server that is not on the list", { link: `#cs=${MOCK_CS}&host=enclave.evil.example` }, T.CHECK_FAILED],
    ["a version that is not approved", { profile: STAGING_PROFILE }, T.CHECK_FAILED],
  ])("stops at %s and sends nothing", async (_name, opts, sentence) => {
    await saveVault();
    await open(opts);
    await until(sentence);
    expect(host.querySelector("button")).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();
    expect(completes()).toBe(0);
    expect(h.getPrfSecret).not.toHaveBeenCalled();
  });

  it("names a wrong clock", async () => {
    vi.mocked(verifyQuote).mockResolvedValue({ ok: false, error: { code: "clock-skew" } });
    await open();
    await until(T.CLOCK_WRONG);
  });

  it("keeps the proof's details out of the page", async () => {
    vi.mocked(verifyQuote).mockResolvedValue({ ok: false, error: { code: "tcb-rejected", detail: "OutOfDate" } });
    await open();
    await until(T.CHECK_FAILED);
    expect(host.textContent).not.toContain("OutOfDate");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("tcb-rejected"));
  });
});

describe("with a saved vault", () => {
  it("one passkey step sends the bundle, registers first, and goes back", async () => {
    await saveVault();
    await open();
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    await until(T.CONNECTING);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    await expectReceivedBundle();
    expect(h.getPrfSecret).toHaveBeenCalledTimes(1);
    const urls = server.calls.map((c) => c.url);
    expect(urls.indexOf(`${RELAY}/v1/register`)).toBeGreaterThan(-1);
    expect(urls.indexOf(`${RELAY}/v1/register`)).toBeLessThan(urls.findIndex((u) => u.endsWith("/complete")));
  });

  it("the bundle names the account of the key, also when the record names another", async () => {
    await saveVault({ smart_account: OTHER_ACCOUNT });
    // Without a list of accounts, which would stop at the record already.
    await open({ profile: { ...MOCK_PROFILE, ownerKeyAccounts: null } });
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    await expectReceivedBundle();
  });

  it("a failed register does not stop the connect", async () => {
    await saveVault();
    const answers = relay({});
    await open({ server: { rest: (url) => (url.endsWith("/v1/register") ? new Response("", { status: 500 }) : answers(url)) } });
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
  });

  it("a cancelled passkey step says so and can be tried again", async () => {
    await saveVault();
    h.getPrfSecret.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await open();
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    await until("The passkey step was cancelled.");
    expect(completes()).toBe(0);
    expect(button(T.CONNECT_WITH_PASSKEY)?.disabled).toBe(false);
  });

  it("a record that this passkey cannot open points to the phrase", async () => {
    await saveVault();
    h.getPrfSecret.mockImplementation(async () => ({ prfSecret: new Uint8Array(32).fill(1) }));
    await open();
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    await until(T.CANNOT_UNLOCK);
    expect(completes()).toBe(0);
    await press(T.USE_PHRASE);
    expect(host.querySelector("textarea")).not.toBeNull();
  });

  it.each([
    ["from an older build (no tag keys)", { wrapped_lsh_seed: undefined, wrapped_dedup_key: undefined }],
    ["older than 30 days", { created_at: Math.floor(Date.now() / 1000) - 31 * 86400 }],
  ])("%s asks for the phrase", async (_name, over) => {
    await saveVault(over);
    await open();
    await until(T.PHRASE_LABEL);
    expect(button(T.CONNECT_WITH_PASSKEY)).toBeUndefined();
  });

  it("without passkeys in this browser asks for the phrase", async () => {
    await saveVault();
    h.support = "blocked";
    await open();
    await until(T.PHRASE_LABEL);
    expect(button(T.CONNECT_WITH_PASSKEY)).toBeUndefined();
  });
});

describe("with a typed phrase", () => {
  async function submit(phrase = PHRASE) {
    await until(T.PHRASE_LABEL);
    await type(phrase);
    await press(T.CONNECT);
  }
  async function arrived() {
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
  }

  it("sends the bundle and keeps nothing on the device", async () => {
    await open();
    await submit();
    await arrived();
    await expectReceivedBundle();
    const urls = server.calls.map((c) => c.url);
    expect(urls.indexOf(`${RELAY}/v1/register`)).toBeLessThan(urls.findIndex((u) => u.endsWith("/complete")));
    // The sign-in that counted the memories is ended again.
    expect(urls).toContain(`${RELAY}/v1/auth/logout`);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain("abandon");
    expect(await hasAnyVault()).toBe(false);
    // The phrase and the keys go to no URL and no request body.
    expect(server.calls.map((c) => c.url + c.body).join("")).not.toContain("abandon");
  });

  it("a mistyped phrase is refused before any request", async () => {
    await open();
    await submit("abandon about");
    await until(T.NOT_A_PHRASE);
    expect(requests(RELAY)).toHaveLength(0);
    expect(completes()).toBe(0);
  });

  it("asks about a vault with no memories", async () => {
    await open({ relay: { memories: 0 } });
    await submit();
    await until(T.NO_MEMORIES);
    expect(completes()).toBe(0);
    await press(T.CHANGE_PHRASE);
    expect(host.querySelector("textarea")!.value).toBe(PHRASE);
    expect(completes()).toBe(0);
    await press(T.CONNECT);
    await until(T.NO_MEMORIES);
    await press(T.CONNECT_ANYWAY);
    await arrived();
    await expectReceivedBundle();
  });

  it("asks about another vault than the saved one", async () => {
    await saveVault({ smart_account: OTHER_ACCOUNT });
    await open();
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.USE_PHRASE);
    await submit();
    await until(T.OTHER_VAULT);
    expect(host.textContent).not.toContain(T.NO_MEMORIES);
    expect(completes()).toBe(0);
    await press(T.CONNECT_ANYWAY);
    await arrived();
  });

  it("does not ask when it is the saved vault", async () => {
    await saveVault();
    await open();
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.USE_PHRASE);
    await submit();
    await arrived();
  });

  it("an unreachable relay is said, and nothing is sent", async () => {
    await open({ relay: { down: true } });
    await submit();
    await until(T.UNREACHABLE);
    expect(completes()).toBe(0);
    expect(button(T.CONNECT)?.disabled).toBe(false);
  });

  it.each([
    [409, T.alreadyConnected("Grok")],
    [410, `${T.tookTooLong("Grok")}`],
    [400, T.connectFailed("Grok")],
  ])("the server's %s ends with its sentence", async (completeStatus, sentence) => {
    await open({ server: { completeStatus } });
    await submit();
    await until(sentence);
    expect(goTo).not.toHaveBeenCalled();
    expect(host.querySelector("button")).toBeNull();
  });
});

describe("an account that is not on the test list", () => {
  const unlisted = { ...MOCK_PROFILE, ownerKeyAccounts: [OTHER_ACCOUNT] };

  it("with a typed phrase: nothing is sent", async () => {
    await open({ profile: unlisted, relay: { memories: 0 } });
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
    await until(T.TEST_PAGE);
    expect(host.textContent).not.toContain(T.NO_MEMORIES);
    expect(completes()).toBe(0);
    expect(server.calls.some((c) => c.url.endsWith("/v1/register"))).toBe(false);
  });

  it("with a saved vault: no passkey step, nothing is sent", async () => {
    await saveVault();
    await open({ profile: unlisted });
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    await until(T.TEST_PAGE);
    expect(h.getPrfSecret).not.toHaveBeenCalled();
    expect(completes()).toBe(0);
  });

  it("with a typed phrase the account comes from the key, whatever the relay says", async () => {
    await open({ profile: unlisted, relay: { account: OTHER_ACCOUNT } });
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
    await until(T.TEST_PAGE);
    expect(completes()).toBe(0);
  });

  it("with a saved vault the account comes from the key, whatever the record says", async () => {
    await saveVault({ smart_account: OTHER_ACCOUNT });
    await open({ profile: unlisted });
    await until(T.CONNECT_WITH_PASSKEY);
    await press(T.CONNECT_WITH_PASSKEY);
    await until(T.TEST_PAGE);
    expect(completes()).toBe(0);
  });

  it("no new vault is offered: it could not be connected", async () => {
    await open();
    await until(T.PHRASE_LABEL);
    expect(button(T.NO_VAULT_YET)).toBeUndefined();
  });

  it("the staging build lists nobody yet", () => {
    expect(STAGING_PROFILE.ownerKeyAccounts).toEqual([]);
  });
});

const words = () => [...host.querySelectorAll("ol li")].map((li) => li.querySelector("span:last-child")!.textContent!);
/** Write the shown words down, type the asked ones, and return the phrase. */
async function backUp(): Promise<string> {
  await until(T.NO_VAULT_YET);
  await press(T.NO_VAULT_YET);
  await until("Write this down");
  const shown = words();
  expect(shown).toHaveLength(12);
  await press("I’ve written it down");
  for (const label of host.querySelectorAll("label")) {
    const input = label.querySelector("input")!;
    const n = Number(label.textContent!.match(/#(\d+)/)![1]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, shown[n - 1]);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  return shown.join(" ");
}

describe("without a vault", () => {
  /** No list of accounts is in force, so a new vault can be connected. */
  const NO_LIST = { ...MOCK_PROFILE, ownerKeyAccounts: null };
  async function arrived() {
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
  }
  async function expectBundleOf(phrase: string) {
    const core = await loadCore();
    const want = JSON.parse(core.deriveBundleFromMnemonic(phrase, 100n, "spa", ACCOUNT)) as { vault: unknown };
    expect(server.received).toHaveLength(1);
    expect(JSON.parse(server.received[0]).vault).toEqual(want.vault);
  }
  const wire = () => server.calls.map((c) => c.url + c.body).join("");

  it("shows a new phrase, checks the copy, saves a passkey and connects", async () => {
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    expect(completes()).toBe(0);
    await press("Continue");
    await arrived();
    await expectBundleOf(phrase);
    expect(await hasAnyVault()).toBe(true);
    expect(wire()).not.toContain(phrase);
    const urls = server.calls.map((c) => c.url);
    expect(urls.indexOf(`${RELAY}/v1/register`)).toBeLessThan(urls.findIndex((u) => u.endsWith("/complete")));
  });

  it.each([
    ["in a browser without passkeys", () => (h.support = "blocked")],
    ["with a passkey that cannot open a vault", () => h.enrolPasskey.mockRejectedValue(new PrfUnsupportedError())],
  ])("%s says the vault is not saved, then connects", async (_name, arrange) => {
    arrange();
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    await press("Continue");
    await until(T.NOT_SAVED);
    expect(completes()).toBe(0);
    await press(T.CONNECT);
    await arrived();
    await expectBundleOf(phrase);
    expect(await hasAnyVault()).toBe(false);
  });

  it("a cancelled passkey step keeps the phrase and can be tried again", async () => {
    h.enrolPasskey.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    await press("Continue");
    await until(ONE_MORE);
    await press("Cancel");
    await until("The passkey step was cancelled.");
    expect(completes()).toBe(0);
    await press("Continue");
    await arrived();
    await expectBundleOf(phrase);
  });

  // The account's address is read from the relay before the passkey is made,
  // and the second question follows the first: Safari can refuse either.
  it.each([
    ["making the passkey", () => h.enrolPasskey],
    ["the passkey's first use", () => h.getPrfSecret],
  ])("%s, refused, is asked again in a press", async (_name, step) => {
    step().mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    await press("Continue");
    await until(ONE_MORE);
    expect(completes()).toBe(0);
    await press("Continue with passkey");
    await arrived();
    await expectBundleOf(phrase);
    expect(step()).toHaveBeenCalledTimes(2);
    expect(await hasAnyVault()).toBe(true);
  });

  it("without the passkey step the user can still connect, saving nothing", async () => {
    h.enrolPasskey.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    expect(button(T.CONNECT_WITHOUT_SAVING)).toBeUndefined();
    await press("Continue");
    await until(ONE_MORE);
    await press("Cancel");
    await until("The passkey step was cancelled.");
    await press(T.CONNECT_WITHOUT_SAVING);
    await arrived();
    await expectBundleOf(phrase);
    expect(await hasAnyVault()).toBe(false);
  });

  it("another vault saved meanwhile does not end the way", async () => {
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    const answer = globalThis.fetch; // saveVault stubs fetch for its own use
    await saveVault({ smart_account: OTHER_ACCOUNT });
    vi.stubGlobal("fetch", answer);
    await press("Continue");
    await until(T.CONNECT_WITHOUT_SAVING);
    await press(T.CONNECT_WITHOUT_SAVING);
    await arrived();
    await expectBundleOf(phrase);
  });

  it.each([410, 500])("after a %i for a new vault the sentence says to keep the phrase", async (status) => {
    await open({ profile: NO_LIST, server: { completeStatus: status } });
    await backUp();
    await press("Continue");
    await until(T.KEEP_NEW_PHRASE);
    expect(host.textContent!.split(T.KEEP_NEW_PHRASE)).toHaveLength(2);
  });

  it("the words must match, and the new phrase is stored nowhere", async () => {
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    const boxes = host.querySelectorAll("input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(boxes[0], "zoo");
      boxes[0].dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(button("Continue")!.disabled).toBe(true);
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, window.location.href]);
    for (const part of [phrase, phrase.split(" ").slice(0, 3).join(" ")]) expect(stored).not.toContain(part);
  });

  it("an unreachable server keeps the phrase for another try", async () => {
    await open({ profile: NO_LIST });
    const phrase = await backUp();
    const answer = globalThis.fetch;
    let drop = true;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      drop && String(input).endsWith("/complete") ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init),
    );
    await press("Continue");
    await until(T.UNREACHABLE);
    drop = false;
    await press(T.CONNECT);
    await arrived();
    await expectBundleOf(phrase);
    expect(h.enrolPasskey).toHaveBeenCalledTimes(1);
  });

  it("can go back to typing a phrase", async () => {
    await open({ profile: NO_LIST });
    await until(T.NO_VAULT_YET);
    await press(T.NO_VAULT_YET);
    await until("Write this down");
    await press(T.HAVE_PHRASE);
    expect(host.querySelector("textarea")).not.toBeNull();
  });

  it("is not offered when a vault is saved here", async () => {
    await saveVault({ wrapped_lsh_seed: undefined });
    await open({ profile: NO_LIST });
    await until(T.PHRASE_LABEL);
    expect(button(T.NO_VAULT_YET)).toBeUndefined();
  });
});

describe("an invitation code", () => {
  const refusal = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });
  const NEEDED = () => refusal(403, "invitation_needed");
  const NOT_VALID = () => refusal(403, "invitation_not_valid");
  const CODE = "ABCD-EFGH-JKMN-PQRS";
  const codeBox = () => host.querySelector<HTMLInputElement>("#connect-invitation");
  const firstCalls = () => requests("/invitation").map((c) => JSON.parse(c.body) as Record<string, string>);
  const arrived = async () => {
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
  };
  /** The next requests to `path` get no answer, until the returned call. */
  function cut(path: string) {
    const answer = globalThis.fetch;
    let down = true;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      down && String(input).endsWith(path) ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init),
    );
    return () => void (down = false);
  }

  async function typeCode(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(codeBox(), value);
      codeBox()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  async function connect(server_: Parameters<typeof stubEnclaveFetch>[1] = {}) {
    await open({ server: server_ });
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
  }
  async function toTheCode(admits: (Response | null)[], completes: (Response | null)[] = []) {
    await connect({ admits: [NEEDED(), ...admits], completes });
    await until(T.INVITATION_NEEDED);
  }

  it("is not asked for when the server does not: the first call is signed, the keys follow", async () => {
    await connect();
    await arrived();
    const [first] = firstCalls();
    expect(Object.keys(first).sort()).toEqual(["owner", "signature", "v"]);
    expect(ownerOfAdmission(first as never, MOCK_HOST, MOCK_CS)).toBe(first.owner);
    expect(server.calls.findIndex((c) => c.url.endsWith("/invitation"))).toBeLessThan(
      server.calls.findIndex((c) => c.url.endsWith("/v1/register")),
    );
    expect(completes()).toBe(1);
  });

  it("is asked for when the server does, before anything else; the keys come last", async () => {
    await toTheCode([]);
    expect(completes()).toBe(0);
    expect(requests("/v1/register")).toHaveLength(0);
    expect(button(T.CONNECT)!.disabled).toBe(true);
    await typeCode(" abcd-efgh-jkmn-pqrs ");
    await press(T.CONNECT);
    await arrived();
    const [first, second] = firstCalls();
    expect(first).not.toHaveProperty("invitation");
    expect(second).toEqual({ ...first, invitation: "ABCDEFGHJKMNPQRS" });
    expect(requests("/complete").map((c) => Object.keys(JSON.parse(c.body)).includes("invitation"))).toEqual([false]);
    expect(requests("/v1/register")).toHaveLength(1);
    await expectReceivedBundle();
  });

  it("a code that is not accepted can be corrected", async () => {
    await toTheCode([NOT_VALID()]);
    await typeCode("0000-0000-0000-0000");
    await press(T.CONNECT);
    await until(T.INVITATION_NOT_VALID);
    expect(completes()).toBe(0);
    await typeCode(CODE);
    await press(T.CONNECT);
    await arrived();
  });

  it.each([
    [429, "too_many_tries", T.tooManyTries("Grok")],
    [503, "full", T.FULL],
    [500, "broken", T.connectFailed("Grok")],
  ])("a %i %s after a code ends with its sentence, and no keys are sent", async (status, error, sentence) => {
    await toTheCode([refusal(status, error)]);
    await typeCode(CODE);
    await press(T.CONNECT);
    await until(sentence);
    expect(codeBox()).toBeNull();
    expect(goTo).not.toHaveBeenCalled();
    expect(completes()).toBe(0);
  });

  it.each(["the first call", "the keys"])("a stopped vault is told at %s, not to start again", async (at) => {
    const stopped = refusal(403, "vault_stopped");
    await connect(at === "the keys" ? { completes: [stopped] } : { admits: [stopped] });
    await until(T.VAULT_STOPPED);
    expect(host.textContent).not.toContain(T.connectFailed("Grok"));
    expect(completes()).toBe(at === "the keys" ? 1 : 0);
  });

  it.each(["/invitation", "/v1/register", "/complete"])(
    "goes nowhere when the page is left while %s runs",
    async (path) => {
      await open();
      await until(T.PHRASE_LABEL);
      const answer = globalThis.fetch;
      let reply!: () => void;
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).endsWith(path)) await new Promise<void>((r) => (reply = r));
        return answer(input, init);
      });
      await type(PHRASE);
      await press(T.CONNECT);
      for (let i = 0; i < 100 && !reply; i++) await settle();
      await act(async () => root.render(<></>));
      await act(async () => reply());
      for (let i = 0; i < 20; i++) await settle();
      expect(completes()).toBe(path === "/complete" ? 1 : 0);
      expect(goTo).not.toHaveBeenCalled();
    },
  );

  it("a full server says so without asking for a code", async () => {
    await connect({ admits: [refusal(503, "full")] });
    await until(T.FULL);
    expect(completes()).toBe(0);
  });

  it("stays when the first call gets no answer, and keeps the keys", async () => {
    await toTheCode([]);
    const restore = cut("/invitation");
    await typeCode(CODE);
    await press(T.CONNECT);
    await until(T.UNREACHABLE);
    expect(codeBox()!.value).toBe(CODE);
    restore();
    await press(T.CONNECT);
    await arrived();
    await expectReceivedBundle();
  });

  it("offers another try when the keys get no answer after the code", async () => {
    await toTheCode([]);
    const restore = cut("/complete");
    await typeCode(CODE);
    await press(T.CONNECT);
    await until(T.UNREACHABLE);
    restore();
    await press(T.TRY_AGAIN);
    await arrived();
    await expectReceivedBundle();
  });

  it("an unanswered first call is not a lost answer: nothing of the keys was sent", async () => {
    await open({ server: { completeStatus: 409 } });
    const restore = cut("/invitation");
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
    await until(T.UNREACHABLE);
    restore();
    await press(T.CONNECT);
    await until(T.alreadyConnected("Grok"));
  });

  it("is asked for again when the keys find no code held", async () => {
    await toTheCode([], [NEEDED()]);
    await typeCode(CODE);
    await press(T.CONNECT);
    await until(T.INVITATION_NEEDED);
    for (let i = 0; i < 100 && completes() < 1; i++) await settle();
    await until(T.INVITATION_NEEDED);
    await press(T.CONNECT);
    await arrived();
    expect(server.received[1]).toBe(server.received[0]);
    expect(requests("/v1/register")).toHaveLength(1);
  });

  it("sends nothing when a recovery phrase is put into the code field", async () => {
    await toTheCode([]);
    await typeCode(PHRASE);
    await press(T.CONNECT);
    await until(T.INVITATION_FORM);
    expect(requests("/invitation")).toHaveLength(1);
    expect(server.calls.some((c) => c.body.includes("abandon"))).toBe(false);
    await typeCode(CODE);
    await press(T.CONNECT);
    await arrived();
  });

  it("drops the keys when the page is closed while the first call runs", async () => {
    const handover = await import("../lib/connect/handover");
    const dropped = vi.spyOn(handover, "drop");
    await open();
    await until(T.PHRASE_LABEL);
    const answer = globalThis.fetch;
    let reply!: (r: Response) => void;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/invitation") ? new Promise<Response>((r) => (reply = r)) : answer(input, init),
    );
    await type(PHRASE);
    await press(T.CONNECT);
    for (let i = 0; i < 100 && !reply; i++) await settle();
    await act(async () => root.render(<></>));
    await act(async () => reply(NEEDED()));
    for (let i = 0; i < 100 && !dropped.mock.calls.length; i++) await settle();
    expect(dropped.mock.calls[0][0].bundle.every((b) => b === 0)).toBe(true);
    expect(completes()).toBe(0);
    dropped.mockRestore();
  });

  it("sends nothing when the page is left while the keys are made", async () => {
    const handover = await import("../lib/connect/handover");
    const dropped = vi.spyOn(handover, "drop");
    await open();
    await until(T.PHRASE_LABEL);
    const answer = globalThis.fetch;
    let reply!: () => void;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/v1/subgraph")) await new Promise<void>((r) => (reply = r));
      return answer(input, init);
    });
    await type(PHRASE);
    await press(T.CONNECT);
    for (let i = 0; i < 100 && !reply; i++) await settle();
    await act(async () => root.render(<></>));
    await act(async () => reply());
    for (let i = 0; i < 100 && !dropped.mock.calls.length; i++) await settle();
    expect(dropped.mock.calls[0][0].bundle.every((b) => b === 0)).toBe(true);
    expect(requests("/invitation")).toHaveLength(0);
    expect(goTo).not.toHaveBeenCalled();
    dropped.mockRestore();
  });

  it("does not keep the keys for ever", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    const handover = await import("../lib/connect/handover");
    const dropped = vi.spyOn(handover, "drop");
    await toTheCode([]);
    await act(async () => void (await vi.advanceTimersByTimeAsync(30 * 60_000)));
    await until(T.tookTooLong("Grok"));
    expect(codeBox()).toBeNull();
    expect(dropped.mock.calls[0][0].bundle.every((b) => b === 0)).toBe(true);
    dropped.mockRestore();
    vi.useRealTimers();
  });

  it("drops the waiting keys when the page is closed", async () => {
    const handover = await import("../lib/connect/handover");
    const dropped = vi.spyOn(handover, "drop");
    await toTheCode([]);
    await act(async () => root.render(<></>));
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped.mock.calls[0][0].bundle.every((b) => b === 0)).toBe(true);
    dropped.mockRestore();
  });
});

describe("when sending goes wrong", () => {
  async function connect() {
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
  }

  it("after a lost answer, 'already connected' is not claimed", async () => {
    // The first answer is lost; the server says the session is done.
    await open({ server: { completeStatus: 409 } });
    const answer = globalThis.fetch;
    let drop = true;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      drop && String(input).endsWith("/complete") ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init),
    );
    await connect();
    await until(T.UNREACHABLE);
    drop = false;
    await press(T.CONNECT);
    await until(T.connectFailed("Grok"));
    expect(host.textContent).not.toContain(T.alreadyConnected("Grok"));
  });

  it("an error while encrypting ends in a sentence, not in 'Connecting…'", async () => {
    const pair = await import("../lib/connect/pair");
    const seal = vi.spyOn(pair, "sealPairV2").mockImplementation(() => {
      throw new Error("bad point");
    });
    await open();
    await connect();
    await until(T.connectFailed("Grok"));
    expect(host.textContent).not.toContain(T.CONNECTING);
    seal.mockRestore();
  });

  it("drops what waits for an answer when the page is closed", async () => {
    await open({ relay: { memories: 0 } });
    await until(T.PHRASE_LABEL);
    const handover = await import("../lib/connect/handover");
    const dropped = vi.spyOn(handover, "drop");
    await type(PHRASE);
    await press(T.CONNECT);
    await until(T.NO_MEMORIES);
    await act(async () => root.render(<></>));
    expect(dropped).toHaveBeenCalledTimes(1);
    expect(dropped.mock.calls[0][0].bundle.every((b) => b === 0)).toBe(true);
    dropped.mockRestore();
  });
});

describe("the assistant's name", () => {
  it("is the one the server says, from the page's list", async () => {
    const muse = buildMockEnclave({ assistant: "muse" });
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: muse.quoteCheck });
    await open({ server: { attestation: () => new Response(JSON.stringify(muse.att)) } });
    await until(T.title("Muse"));
    expect(host.textContent).toContain(T.notEndToEnd("Muse"));
    expect(host.textContent).not.toContain("Grok");
  });

  it("a server that names another assistant is refused", async () => {
    const other = buildMockEnclave({ assistant: "Somebody" });
    await open({ server: { attestation: () => new Response(JSON.stringify(other.att)) } });
    await until(T.CHECK_FAILED);
    expect(host.textContent).not.toContain("Somebody");
  });

  it("is in the list, not in the texts or the page", () => {
    for (const file of ["src/lib/connect/texts.ts", "src/pages/ConnectPage.tsx"]) {
      expect(readFileSync(resolve(__dirname, "../..", file), "utf8")).not.toMatch(/grok|muse/i);
    }
  });
});

describe("a server with a key of its own", () => {
  const SESSION_KEY = `0x${"5a".repeat(20)}`;
  const IMPLEMENTATION = `0x${"12".repeat(20)}`;
  const keyed = buildMockEnclave({ sessionKey: SESSION_KEY });
  const refusal = (status: number, error: string) => new Response(JSON.stringify({ error }), { status });

  /** The page of a build with account code. `anyAccount`: no list of test accounts. */
  async function openKeyed(server_: Parameters<typeof stubEnclaveFetch>[1] = {}, anyAccount = false) {
    vi.mocked(verifyQuote).mockResolvedValue({ ok: true, value: keyed.quoteCheck });
    server = stubEnclaveFetch(keyed, { rest: relay({}), ...server_ });
    window.history.replaceState(null, "", `/connect${LINK}`);
    const profile = { ...MOCK_PROFILE, accountImplementation: IMPLEMENTATION };
    const listed = anyAccount ? { ...profile, ownerKeyAccounts: null } : profile;
    await act(async () => root.render(app(listed as typeof MOCK_PROFILE)));
  }

  async function connect(server_: Parameters<typeof stubEnclaveFetch>[1] = {}) {
    await openKeyed(server_);
    await until(T.PHRASE_LABEL);
    await type(PHRASE);
    await press(T.CONNECT);
  }

  beforeEach(() => {
    h.addServerKey.mockReset().mockResolvedValue("on-chain");
  });

  it("is sent the vault keys after its key is on the account", async () => {
    await connect();
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    expect(h.addServerKey).toHaveBeenCalledTimes(1);
    expect(h.addServerKey.mock.calls[0][0]).toMatchObject({
      sessionKey: SESSION_KEY,
      smartAccount: ACCOUNT,
      chainId: 100,
      dataContract: STAGING_PROFILE.dataContract,
      implementation: IMPLEMENTATION,
    });
    const envelope = JSON.parse(server.received[0]);
    expect(envelope.owner_signature).toMatch(/^0x[0-9a-f]{130}$/);
    const sent = JSON.parse(envelope.vault_keys);
    expect(sent.schema).toBe("vault-keys-v1");
    expect(sent.signing).toBeUndefined();
    // The page's copy of the owner key is wiped by then.
    expect(h.addServerKey.mock.calls[0][0].ownerKey.every((b: number) => b === 0)).toBe(true);
  });

  it("asks before the account contract is upgraded, in the approved words", async () => {
    h.addServerKey.mockResolvedValueOnce("needs-consent");
    await connect();
    await until(T.UPGRADE_CONSENT);
    expect(host.textContent).toContain(
      "This upgrade stays. Our server gets a key that can save to your vault for 90 days. You can turn it off in Settings.",
    );
    expect(completes()).toBe(0);
    expect(goTo).not.toHaveBeenCalled();
    await press(T.CONNECT);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    expect(h.addServerKey.mock.calls[1][0].consented).toBe("upgrade");
    expect(requests("/invitation")).toHaveLength(1);
  });

  it("asks before every new key, also of an account that is upgraded already", async () => {
    h.addServerKey.mockResolvedValueOnce("needs-key-consent");
    await connect();
    await until(T.KEY_CONSENT);
    expect(T.KEY_CONSENT).toBe(
      "Our server gets a key that can save to your vault for 90 days. You can turn it off in Settings.",
    );
    expect(host.textContent).not.toContain("upgrade");
    expect(completes()).toBe(0);
    await press(T.CONNECT);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    expect(h.addServerKey.mock.calls[1][0].consented).toBe("key");
  });

  it("asks again, about the upgrade, when the account turns out to need it", async () => {
    h.addServerKey.mockResolvedValueOnce("needs-key-consent").mockResolvedValueOnce("needs-consent");
    await connect();
    await until(T.KEY_CONSENT);
    await press(T.CONNECT);
    await until(T.UPGRADE_CONSENT);
    await press(T.CONNECT);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    expect(h.addServerKey.mock.calls.map((call) => call[0].consented)).toEqual([undefined, "key", "upgrade"]);
  });

  it("adds no key when the proof names another key than the server", async () => {
    const swapped = { ...keyed.att, session_key: `0x${"6b".repeat(20)}` };
    await openKeyed({ attestation: () => new Response(JSON.stringify(swapped)) });
    await until(T.CHECK_FAILED);
    expect(h.addServerKey).not.toHaveBeenCalled();
    expect(server.calls).toHaveLength(1);
  });

  it("keeps a new vault that gets no answer to its keys, and tries again", async () => {
    h.addServerKey.mockResolvedValueOnce("needs-consent");
    await openKeyed({}, true);
    await backUp();
    const answer = globalThis.fetch;
    let drop = true;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      drop && String(input).endsWith("/complete") ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init),
    );
    await press("Continue");
    await until(T.UPGRADE_CONSENT);
    await press(T.CONNECT);
    await until(T.UNREACHABLE);
    drop = false;
    await press(T.TRY_AGAIN);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
    expect(h.addServerKey).toHaveBeenCalledTimes(3);
  });

  it("says that no keys were sent when the key could not be added, and tries again", async () => {
    h.addServerKey.mockResolvedValueOnce("not-added");
    await connect();
    await until(T.KEY_NOT_ADDED);
    expect(completes()).toBe(0);
    await press(T.TRY_AGAIN);
    for (let i = 0; i < 100 && !goTo.mock.calls.length; i++) await settle();
    expect(goTo).toHaveBeenCalledWith(CONTINUE);
  });

  it.each([
    ["list-full", T.keyListFull("Grok")],
    ["daily-limit", T.KEYS_DAILY_LIMIT],
  ])("stops at %s with its own sentence", async (result, sentence) => {
    h.addServerKey.mockResolvedValue(result);
    await connect();
    await until(sentence);
    expect(completes()).toBe(0);
    expect(button(T.TRY_AGAIN)).toBeUndefined();
  });

  it("adds no key when the server does not let the account come", async () => {
    await connect({ admits: [refusal(403, "vault_stopped")] });
    await until(T.VAULT_STOPPED);
    expect(h.addServerKey).not.toHaveBeenCalled();
  });
});
