// @vitest-environment jsdom
/** A download is offered only from a vault that was just read whole. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let vault: Record<string, unknown> = {};
vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ keys: {}, smartAccount: "0xabc", chainId: 100, forgetDevice: vi.fn() }),
}));
vi.mock("../hooks/useVault", () => ({ useVault: () => vault }));
vi.mock("../components/AppHeader", () => ({ AppHeader: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));
const { SettingsPage } = await import("./SettingsPage");

let root: Root;
let host: HTMLDivElement;
async function show(state: Record<string, unknown>) {
  vault = { data: { items: [{}], unreadable: 0 }, refetch: vi.fn(), ...state };
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
  return [...host.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Export"));
}
afterEach(async () => {
  await act(async () => root.unmount());
});

describe("Settings export", () => {
  it("is offered once the vault was read", async () => {
    expect((await show({})).map((b) => b.disabled)).toEqual([false, false]);
  });
  it("waits while the vault is being read again", async () => {
    expect((await show({ isFetching: true })).map((b) => b.disabled)).toEqual([true, true]);
    expect(host.textContent).toContain("Reading your vault");
  });
  it("is not offered from an older read after a failed one", async () => {
    expect((await show({ isError: true })).map((b) => b.disabled)).toEqual([true, true]);
    expect(host.textContent).toContain("could not be read");
  });
  it("says how many memories are missing", async () => {
    await show({ data: { items: [{}], unreadable: 2 } });
    expect(host.textContent).toContain("INCOMPLETE: 2 memories");
  });
  it("says that an empty vault has nothing to export", async () => {
    await show({ data: { items: [], unreadable: 0 } });
    expect(host.textContent).toContain("There are no memories to export");
  });
  it("says that the vault changed while it was read", async () => {
    await show({ data: { items: [{}], unreadable: 0, changed: true } });
    expect(host.textContent).toContain("changed while they were read");
  });
});
