// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { STAGING_PROFILE } from "../lib/connect/config";
import * as T from "../lib/connect/texts";
import { mockConnections } from "../lib/connect/mock-connections.test-util";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ withMasterKey: vi.fn() }));
vi.mock("../contexts/CryptoContext", () => ({ useCrypto: () => ({ withMasterKey: h.withMasterKey }) }));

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
  await act(async () => root.render(<ConnectionsSection profile={STAGING_PROFILE} />));
  return server;
}

beforeEach(() => {
  h.withMasterKey.mockReset().mockImplementation((fn: (k: Uint8Array) => Promise<unknown>) => fn(new Uint8Array(32).fill(7)));
  confirmed.mockReset().mockReturnValue(true);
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
    expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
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
    await open([GROK], { end: () => new Response("x", { status }) });
    await press(T.SHOW_CONNECTIONS);
    await press(T.DISCONNECT);
    expect(text()).toContain(sentence);
    expect(text()).not.toContain(T.disconnected("Grok"));
  });

  it("a cancelled passkey step says so and sends nothing", async () => {
    h.withMasterKey.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    const server = await open();
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain("The passkey step was cancelled.");
    expect(server.calls).toHaveLength(0);
  });

  it("an unreachable server says so", async () => {
    await open();
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    await press(T.SHOW_CONNECTIONS);
    expect(text()).toContain(T.UNREACHABLE);
    expect(text()).not.toContain(T.NO_CONNECTIONS);
  });
});
