// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Routes, Route } from "react-router-dom";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const forgetDevice = vi.fn();
vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ keys: {}, smartAccount: "0xabc", chainId: 100, forgetDevice }),
}));
vi.mock("../hooks/useVault", () => ({ useVault: () => ({ data: { items: [] } }) }));
vi.mock("../components/AppHeader", () => ({ AppHeader: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => ({ data: undefined }) }));
const { SettingsPage } = await import("./SettingsPage");
const { FORGET_DEVICE_SUMMARY, DEVICE_FORGETS_COPY, PHRASE_NOT_STORED_COPY } = await import("../lib/recoveryStatusCopy");

let root: Root;
let host: HTMLDivElement;
const forget = () =>
  act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Forget this device")!.click());

beforeEach(async () => {
  forgetDevice.mockReset();
  vi.stubGlobal("confirm", () => true);
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={["/settings"]}>
        <Routes>
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/unlock" element={<p>UNLOCK PAGE</p>} />
        </Routes>
      </MemoryRouter>,
    ),
  );
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

describe("Settings", () => {
  it("says what Forget removes, when the device forgets, and that the phrase is not kept", () => {
    for (const copy of [FORGET_DEVICE_SUMMARY, DEVICE_FORGETS_COPY, PHRASE_NOT_STORED_COPY]) {
      expect(host.textContent).toContain(copy);
    }
  });
  it("Forget goes to the unlock page when it worked", async () => {
    forgetDevice.mockResolvedValue(undefined);
    await forget();
    expect(host.textContent).toContain("UNLOCK PAGE");
  });
  it("a failed Forget stays, says so, and can be tried again", async () => {
    forgetDevice.mockRejectedValueOnce(new Error("idb")).mockResolvedValue(undefined);
    await forget();
    expect(host.textContent).toContain("Couldn’t forget this device");
    await forget();
    expect(host.textContent).toContain("UNLOCK PAGE");
  });
  it("a declined Forget does nothing", async () => {
    vi.stubGlobal("confirm", () => false);
    await forget();
    expect(forgetDevice).not.toHaveBeenCalled();
  });
});
