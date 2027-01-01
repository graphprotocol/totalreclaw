// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { STAGING_PROFILE } from "../lib/connect/config";
import { verifyQuote } from "../lib/connect/dcap";
import { MOCK_PROFILE } from "../lib/connect/mock-enclave.test-util";
import * as T from "../lib/connect/texts";
import { PageError } from "../lib/pageError";
import { mockConnections, quoteCheckOf } from "../lib/connect/mock-connections.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The words of usePasskeyPress, which is in every build and so keeps its own. */
const ONE_MORE = "The passkey step did not open, or it was closed. Press the button to go on.";

const h = vi.hoisted(() => ({
  withMasterKey: vi.fn(),
  vaultKeys: { walletAddress: "0x1111111111111111111111111111111111111111" },
  readServerKeys: vi.fn(),
  revokeServerKey: vi.fn(),
}));
vi.mock("../lib/connect/dcap", () => ({ verifyQuote: vi.fn(), fetchCollateral: vi.fn(async () => ({ ok: true, value: {} })) }));
vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ keys: h.vaultKeys, withMasterKey: h.withMasterKey }),
}));
vi.mock("../lib/connect/serverKeys", () => ({
  readServerKeys: h.readServerKeys,
  revokeServerKey: h.revokeServerKey,
}));

const { default: ConnectionsSection } = await import("./ConnectionsSection");

const GROK = { id: "c1", assistant: "grok", connected_at: Date.UTC(2027, 0, 2, 12) / 1000 };
const USED = { ...GROK, last_used_at: Date.UTC(2027, 0, 9, 12) / 1000 };
const MUSE = { id: "c2", assistant: "muse", connected_at: Date.UTC(2027, 0, 3, 12) / 1000 };

let root: Root;
let host: HTMLDivElement;
const confirmed = vi.fn();
const text = () => host.textContent ?? "";
const buttons = (label: string) => [...host.querySelectorAll("button")].filter((b) => b.textContent === label);
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 10)));
async function press(label: string, nth = 0) {
  await act(async () => buttons(label)[nth].click());
  await settle();
}
async function open(connections = [GROK], answers: Parameters<typeof mockConnections>[1] = {}) {
  const server = mockConnections(connections, answers);
  await act(async () => root.render(<ConnectionsSection profile={MOCK_PROFILE} />));
  return server;
}

beforeEach(() => {
  h.withMasterKey.mockReset().mockImplementation((fn: (k: Uint8Array) => Promise<unknown>) => fn(new Uint8Array(32).fill(7)));
  confirmed.mockReset().mockReturnValue(true);
  vi.mocked(verifyQuote).mockReset().mockImplementation(quoteCheckOf);
  vi.stubGlobal("confirm", confirmed);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("connected assistants in Settings", () => {
  it("asks for nothing until the button, then lists with one passkey step", async () => {
    const server = await open();
    expect(server.calls).toHaveLength(0);
    expect(h.withMasterKey).not.toHaveBeenCalled();
    expect(text()).toContain(T.REMOVING_IS_NOT_ENOUGH);
    expect(text()).toContain(T.KEYS_CANNOT_CHANGE);
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain("Connected to Grok");
    expect(text()).toContain("2027");
    expect(h.withMasterKey).toHaveBeenCalledTimes(1);
  });

  it("says since when and when it was last used", async () => {
    await open([USED, MUSE]);
    await press(T.SHOW_CONNECTIONS);
    const [grok, muse] = [...host.querySelectorAll("li")].map((li) => li.textContent);
    const day = (s: number) => new Date(s * 1000).toLocaleDateString();
    expect(grok).toContain(`since ${day(GROK.connected_at)}, last used ${day(USED.last_used_at)}`);
    expect(muse).not.toContain("last used");
  });

  it("says when nothing is connected", async () => {
    await open([]);
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.NO_CONNECTIONS);
  });

  it("disconnects after a question, with no second passkey step", async () => {
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.disconnectQuestion("Grok", true));
    expect(server.left()).toEqual([]);
    expect(text()).toContain(T.disconnected("Grok"));
    expect(text()).not.toContain("Connected to Grok");
    expect(h.withMasterKey).toHaveBeenCalledTimes(1);
  });

  it("a no to the question ends nothing", async () => {
    confirmed.mockReturnValue(false);
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(server.left()).toEqual([GROK]);
    expect(server.asked.some((a) => a.action === "end")).toBe(false);
  });

  it("says the keys are deleted only when the last connection ends", async () => {
    await open([GROK, MUSE]);
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT, 1);
    expect(confirmed).toHaveBeenCalledWith(T.disconnectQuestion("Muse", false));
    expect(T.disconnectQuestion("Muse", false)).not.toContain("deletes your keys");
    expect(T.disconnectQuestion("Muse", true)).toContain("Our server deletes your keys.");
    expect(text()).toContain("Connected to Grok");
    expect(text()).not.toContain("Connected to Muse");
  });

  it("asks with the list as it is now, and shows what is left", async () => {
    const server = await open([GROK]);
    await press(T.SHOW_CONNECTIONS);
    server.add(MUSE); // connected on another device after the list was shown
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.disconnectQuestion("Grok", false));
    expect(text()).toContain("Connected to Muse");
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });

  it("an assistant it does not know can still be disconnected", async () => {
    const server = await open([{ id: "c3", assistant: "Somebody", connected_at: 1 }]);
    await press(T.SHOW_CONNECTIONS);
    expect(text()).not.toContain("Somebody");
    await press(T.DISCONNECT);
    expect(server.left()).toEqual([]);
  });

  it.each([
    ["expired", 401, T.SHOW_AGAIN],
    ["refused", 500, T.CONNECTIONS_FAILED],
  ])("a disconnect that is %s says so and claims nothing", async (_name, status, sentence) => {
    await open([GROK], { end: () => ({ status }) });
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(text()).toContain(sentence);
    expect(text()).not.toContain(T.disconnected("Grok"));
  });

  // Safari can refuse a question that comes some seconds after the click. The
  // browser says the same for a question the user closed.
  it("a refused passkey question is asked again in a press, with the same proof", async () => {
    h.withMasterKey.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(ONE_MORE);
    expect(server.asked).toHaveLength(0);
    // The question is asked while the press is handled, not after it.
    await act(async () => {
      buttons("Continue with passkey")[0].click();
      expect(h.withMasterKey).toHaveBeenCalledTimes(2);
    });
    await settle();
    expect(text()).toContain("Connected to Grok");
    expect(text()).not.toContain(ONE_MORE);
    expect(buttons("Continue with passkey")).toHaveLength(0);
    expect(server.calls.filter((c) => c.url.includes("/connections/proof?"))).toHaveLength(1);
  });

  it("a cancelled passkey step says so and sends nothing", async () => {
    h.withMasterKey.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    await press("Cancel");
    expect(text()).toContain("The passkey step was cancelled.");
    expect(text()).not.toContain(ONE_MORE);
    // The proof was read; nothing was signed or asked for.
    expect(server.calls.map((c) => c.url.split("?")[0].split("/").pop())).toEqual(["proof"]);
    expect(server.asked).toHaveLength(0);
  });

  it("an unreachable server says so", async () => {
    await open();
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.UNREACHABLE);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });
});

describe("the server's proof", () => {
  const REFUSED = { ok: false as const, error: { code: "quote-invalid" as const } };
  const paths = (server: ReturnType<typeof mockConnections>) =>
    server.calls.map((c) => c.url.split("?")[0].split("/").pop());

  beforeEach(() => vi.spyOn(console, "warn").mockImplementation(() => {}));

  it("is checked before anything signed goes out, and once", async () => {
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(paths(server).slice(0, 3)).toEqual(["proof", "challenge", "sealed"]);
    expect(paths(server).filter((p) => p === "proof")).toHaveLength(1);
    expect(verifyQuote).toHaveBeenCalledTimes(1);
    expect(server.left()).toEqual([]);
  });

  it("that fails: nothing more goes out, and a sentence says so", async () => {
    vi.mocked(verifyQuote).mockResolvedValue(REFUSED);
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.CHECK_FAILED);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
    expect(paths(server)).toEqual(["proof"]);
    expect(h.withMasterKey).not.toHaveBeenCalled();
    // The button checks again.
    vi.mocked(verifyQuote).mockImplementation(quoteCheckOf);
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain("Connected to Grok");
    expect(text()).not.toContain(T.CHECK_FAILED);
  });

  it("is checked again once the server has started again", async () => {
    const server = await open([GROK], { end: () => new Response("{}", { status: 409 }) });
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(text()).toContain(T.SHOW_AGAIN);
    await press(T.SHOW_CONNECTIONS);
    expect(paths(server).filter((p) => p === "proof")).toHaveLength(2);
  });
});

describe("assistants with their own server key", () => {
  const PROFILE = { ...MOCK_PROFILE, accountImplementation: "0x2222222222222222222222222222222222222222" };
  const KEY = `0x${"ab".repeat(20)}`;
  const OTHER = `0x${"cd".repeat(20)}`;
  const LATER = Math.floor(Date.now() / 1000) + 86_400;
  const onChain = (...keys: string[]) => keys.map((key) => ({ key, target: "", validUntil: LATER }));
  const KEYED = { ...GROK, key: KEY };
  const day = (s: number) => new Date(s * 1000).toLocaleDateString();

  let chain: string[];
  let order: string[];
  beforeEach(() => {
    chain = [KEY];
    order = [];
    h.readServerKeys.mockReset().mockImplementation(async () => onChain(...chain));
    h.revokeServerKey.mockReset().mockImplementation(async (_keys, _withOwnerKey, key: string) => {
      order.push("revoke");
      chain = chain.filter((k) => k !== key);
    });
  });

  async function openKeyed(connections: Parameters<typeof mockConnections>[0] = [KEYED], answers: Parameters<typeof mockConnections>[1] = {}) {
    const server = mockConnections(connections, answers);
    await act(async () => root.render(<ConnectionsSection profile={PROFILE} />));
    await press(T.SHOW_CONNECTIONS);
    return server;
  }

  it("shows until when the assistant can save", async () => {
    await openKeyed();
    expect(text()).toContain("Connected to Grok");
    expect(text()).toContain(T.savesUntil(day(LATER)));
    expect(h.readServerKeys).toHaveBeenCalledWith(h.vaultKeys);
  });

  it("revokes on the chain first, then ends the connection at the server", async () => {
    const server = await openKeyed();
    h.revokeServerKey.mockImplementationOnce(async () => {
      order.push(server.asked.some((a) => a.action === "end") ? "server first" : "revoke");
      chain = [];
    });
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.disconnectQuestion("Grok", true));
    expect(order).toEqual(["revoke"]);
    expect(server.left()).toEqual([]);
    expect(text()).toContain(T.disconnected("Grok"));
    expect(text()).toContain(T.NO_CONNECTIONS);
  });

  it("a revoke that fails leaves the server connection and claims nothing", async () => {
    const server = await openKeyed();
    h.revokeServerKey.mockRejectedValue(new Error("down"));
    await press(T.DISCONNECT);
    expect(server.left()).toEqual([KEYED]);
    expect(text()).not.toContain(T.disconnected("Grok"));
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
  });

  it("says when the key is off but the server did not confirm the end", async () => {
    await openKeyed([KEYED], { end: () => ({ status: 500 }) });
    await press(T.DISCONNECT);
    expect(text()).toContain(T.savingStopped("Grok"));
    expect(text()).not.toContain(T.disconnected("Grok"));
  });

  const STOPS_SOON =
    "The assistant stops within a few minutes, and up to one hour if our server cannot read the chain at that time.";

  it("does not claim an immediate stop when only the key on the chain is off", async () => {
    expect(T.savingStopped("Grok")).toContain(STOPS_SOON);
    expect(T.revokeQuestion("Grok")).toContain(STOPS_SOON);
    for (const words of [T.savingStopped("Grok"), T.revokeQuestion("Grok")]) expect(words).not.toContain("no longer");
  });

  it("says the same when the key is found gone and the server cannot be asked", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await act(async () => root.render(<ConnectionsSection profile={PROFILE} />));
    await press(T.SHOW_CONNECTIONS);
    chain = [];
    await press(T.DISCONNECT);
    expect(h.revokeServerKey).not.toHaveBeenCalled();
    expect(text()).toContain(T.savingStopped(T.serverKey(KEY)));
  });

  it("claims nothing for a connection without a named key when the server goes away", async () => {
    chain = [OTHER];
    await openKeyed([GROK]);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await press(T.DISCONNECT, 0);
    expect(h.revokeServerKey).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Our server cannot be reached, so nothing was changed for Grok. Try again later.",
    );
  });

  it("asks about a key that the server does not name with no word of a delay", async () => {
    chain = [KEY, OTHER];
    await openKeyed();
    await press(T.DISCONNECT, 1);
    const question = confirmed.mock.calls[0][0] as string;
    expect(question).toContain("It can no longer save memories.");
    expect(question).not.toContain(STOPS_SOON);
  });

  it("lists and revokes the keys of the chain when the server cannot be reached", async () => {
    mockConnections([KEYED]);
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await act(async () => root.render(<ConnectionsSection profile={PROFILE} />));
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.SERVER_NOT_REACHED);
    expect(text()).toContain(T.serverKey(KEY));
    const prompts = h.withMasterKey.mock.calls.length;
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.revokeQuestion(T.serverKey(KEY)));
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(text()).toContain(T.savingStopped(T.serverKey(KEY)));
    // No passkey step for a server that just could not be reached, and no
    // word that nothing is connected; the button asks it again.
    expect(h.withMasterKey.mock.calls.length).toBe(prompts);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
    expect(buttons(T.SHOW_CONNECTIONS)).toHaveLength(1);
    mockConnections([]);
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.NO_CONNECTIONS);
    expect(text()).not.toContain(T.SERVER_NOT_REACHED);
  });

  it("turns a key off on the chain when the server fails the check", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(verifyQuote).mockResolvedValue({ ok: false, error: { code: "quote-invalid" } });
    const server = await openKeyed();
    expect(text()).toContain(T.SERVER_NOT_CHECKED);
    expect(text()).not.toContain(T.SERVER_NOT_REACHED);
    expect(text()).toContain(T.serverKey(KEY));
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.revokeQuestion(T.serverKey(KEY)));
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(text()).toContain(T.savingStopped(T.serverKey(KEY)));
    // Only the proof was ever asked for, and the owner key signed nothing for the server.
    expect(server.calls.every((c) => c.url.includes("/connections/proof?"))).toBe(true);
    expect(h.withMasterKey).not.toHaveBeenCalled();
    expect(server.left()).toEqual([KEYED]);
  });

  // Neither a reply without the seal nor a server that refuses its own token
  // may keep the keys of the chain out of sight.
  const ALWAYS_409 = () => new Response("{}", { status: 409 });
  it.each<[string, Parameters<typeof mockConnections>[1]]>([
    ["a 409 to every sealed request", { session: ALWAYS_409, list: ALWAYS_409 }],
    ["a 401 to every list", { list: () => ({ status: 401 }) }],
  ])("lists and turns off the keys of the chain despite %s", async (_name, answers) => {
    await openKeyed([KEYED], answers);
    expect(text()).toContain(T.serverKey(KEY));
    expect(text()).toContain(T.SERVER_NOT_REACHED);
    expect(text()).not.toContain(T.SHOW_AGAIN);
    await press(T.DISCONNECT);
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(text()).toContain(T.savingStopped(T.serverKey(KEY)));
  });

  // The list is read again before the question, so a server can take the
  // first one and refuse the next.
  it.each<[string, () => { status: number } | Response]>([
    ["a sealed 401", () => ({ status: 401 })],
    ["a plain 409", ALWAYS_409],
  ])("turns the key off although the next list gets %s", async (_name, refusal) => {
    let refuse = false;
    await openKeyed([KEYED], { list: () => (refuse ? refusal() : { status: 200, connections: [KEYED] }) });
    refuse = true;
    await press(T.DISCONNECT);
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(text()).toContain(T.savingStopped(T.serverKey(KEY)));
    expect(text()).not.toContain(T.SHOW_AGAIN);
  });

  it("asks for the button again for a token that is five minutes old, and checks the server anew", async () => {
    let refuse = false;
    const server = await openKeyed([KEYED], {
      list: () => (refuse ? { status: 401 } : { status: 200, connections: [KEYED] }),
    });
    const later = Date.now() + 301_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    refuse = true;
    await press(T.DISCONNECT);
    expect(text()).toContain(T.SHOW_AGAIN);
    expect(confirmed).not.toHaveBeenCalled();
    expect(h.revokeServerKey).not.toHaveBeenCalled();
    // The keys of the chain are listed meanwhile, each with its button.
    expect(text()).toContain(T.serverKey(KEY));
    expect(buttons(T.DISCONNECT)).toHaveLength(1);
    refuse = false;
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain("Connected to Grok");
    expect(server.calls.filter((c) => c.url.includes("/connections/proof?"))).toHaveLength(2);
  });

  it("after an old token, turns a key off without the server", async () => {
    let refuse = false;
    const server = await openKeyed([KEYED], {
      list: () => (refuse ? { status: 401 } : { status: 200, connections: [KEYED] }),
    });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    refuse = true;
    await press(T.DISCONNECT);
    const sent = server.calls.length;
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.revokeQuestion(T.serverKey(KEY)));
    expect(h.revokeServerKey).toHaveBeenCalledTimes(1);
    expect(server.calls).toHaveLength(sent);
  });

  it("still lists the keys when the server refuses to end a connection without one", async () => {
    chain = [OTHER];
    await openKeyed([GROK], { end: () => ({ status: 401 }) });
    await press(T.DISCONNECT, 0);
    expect(text()).toContain(T.SHOW_AGAIN);
    expect(text()).toContain(T.serverKey(OTHER));
    await press(T.DISCONNECT);
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), OTHER, 100);
  });

  it("lists and turns off the keys of the chain without the passkey step for the server", async () => {
    h.withMasterKey.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    const server = await openKeyed();
    await press("Cancel");
    expect(text()).toContain("The passkey step was cancelled.");
    expect(text()).toContain(T.serverKey(KEY));
    await press(T.DISCONNECT);
    expect(confirmed).toHaveBeenCalledWith(T.revokeQuestion(T.serverKey(KEY)));
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(server.asked).toHaveLength(0);
  });

  it("lists the keys of the chain after a failure of any other kind", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    h.withMasterKey.mockRejectedValue(new PageError("No vault on this device."));
    await openKeyed();
    expect(text()).toContain("No vault on this device.");
    expect(text()).toContain(T.serverKey(KEY));
    expect(buttons(T.DISCONNECT)).toHaveLength(1);
  });

  // The signature for the chain comes after several requests to the relay.
  it("asks for the signature that turns a key off again in a press", async () => {
    let signed = 0;
    h.revokeServerKey.mockImplementation(async (_keys, withOwnerKey, key: string) => {
      await withOwnerKey(async () => signed++);
      chain = chain.filter((k) => k !== key);
    });
    const server = await openKeyed();
    h.withMasterKey.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await press(T.DISCONNECT);
    expect(signed).toBe(0);
    expect(server.left()).toEqual([KEYED]);
    await press("Continue with passkey");
    expect(signed).toBe(1);
    expect(h.revokeServerKey).toHaveBeenCalledTimes(1);
    expect(server.left()).toEqual([]);
    expect(text()).toContain(T.disconnected("Grok"));
  });

  it("ends a passkey step that waits when the page goes away", async () => {
    let ended: unknown;
    h.revokeServerKey.mockImplementation(async (_keys, withOwnerKey) => {
      await withOwnerKey(async () => {}).catch((e: unknown) => {
        ended = e;
        throw e;
      });
    });
    await openKeyed();
    h.withMasterKey.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await press(T.DISCONNECT);
    expect(ended).toBeUndefined();
    await act(async () => root.unmount());
    await settle();
    expect(ended).toMatchObject({ name: "NotAllowedError" });
  });

  it("with no key on the chain, a server that refuses its own token is a failure", async () => {
    chain = [];
    await openKeyed([KEYED], { list: () => ({ status: 401 }) });
    expect(text()).toContain(T.CONNECTIONS_FAILED);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });

  it("shows a key the server does not name, and revokes it without a server call", async () => {
    chain = [KEY, OTHER];
    const server = await openKeyed();
    expect(text()).toContain(T.serverKey(OTHER));
    await press(T.DISCONNECT, 1);
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), OTHER, 100);
    expect(server.asked.some((a) => a.action === "end")).toBe(false);
    expect(text()).toContain("Connected to Grok");
    expect([...host.querySelectorAll("li")]).toHaveLength(1);
    expect(text()).toContain(T.keyOff(T.serverKey(OTHER)));
  });

  it("with no key on the chain, an unreachable server is not an empty list", async () => {
    chain = [];
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await act(async () => root.render(<ConnectionsSection profile={PROFILE} />));
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.UNREACHABLE);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });

  // A node that is behind, or a server that leaves a name out, must not make
  // the page say that a key is off.
  it.each([
    ["the key is known from the chain only", [] as never[]],
    ["the server names the key", [KEYED]],
  ])("claims nothing when the account then reads as one without keys, and %s", async (_name, connections) => {
    const server = await openKeyed(connections);
    h.readServerKeys.mockResolvedValue(null);
    await press(T.DISCONNECT);
    expect(text()).toContain(T.ACCOUNT_NOT_READ);
    expect(text()).not.toContain("Disconnected");
    expect(text()).not.toContain(T.NO_CONNECTIONS);
    expect(confirmed).not.toHaveBeenCalled();
    expect(h.revokeServerKey).not.toHaveBeenCalled();
    expect(server.asked.some((a) => a.action === "end")).toBe(false);
  });

  it("shows nothing when the server names a key and the account reads as one without keys", async () => {
    h.readServerKeys.mockResolvedValue(null);
    await openKeyed();
    expect(text()).toContain(T.ACCOUNT_NOT_READ);
    expect(text()).not.toContain("Connected to Grok");
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });

  it("an account without a key list, and no key named, has no server keys", async () => {
    h.readServerKeys.mockResolvedValue(null);
    await openKeyed([GROK]);
    expect(text()).toContain("Connected to Grok");
    await press(T.DISCONNECT);
    expect(text()).toContain(T.disconnected("Grok"));
  });

  it("turns the key off although the server stopped naming it", async () => {
    const server = await openKeyed();
    server.add({ ...GROK, key: undefined });
    server.remove(KEYED);
    await press(T.DISCONNECT);
    expect(h.revokeServerKey).toHaveBeenCalledWith(h.vaultKeys, expect.any(Function), KEY, 100);
    expect(text()).not.toContain(T.serverKey(KEY));
    expect(text()).toContain(T.NO_CONNECTIONS);
  });

  it("says that a key the server does not name can still save", async () => {
    chain = [KEY, OTHER];
    await openKeyed();
    expect(text()).toContain(T.UNNAMED_KEY);
    await press(T.DISCONNECT, 1);
    expect(text()).not.toContain(T.UNNAMED_KEY);
  });

  it("a build without server keys reads no chain", async () => {
    await open();
    await press(T.SHOW_CONNECTIONS);
    expect(h.readServerKeys).not.toHaveBeenCalled();
    expect(text()).toContain("Connected to Grok");
  });
});
