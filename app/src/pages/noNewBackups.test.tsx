// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { StaticRouter } from "react-router-dom/server";

let records: unknown[] | undefined = [];
let fileAt: string | null = null;

vi.mock("../contexts/CryptoContext", () => ({
  useCrypto: () => ({ status: "unlocked", keys: {}, smartAccount: "0xabc", chainId: 100, forgetDevice: vi.fn() }),
}));
vi.mock("../hooks/useVault", () => ({ useVault: () => ({ data: { items: [] } }) }));
vi.mock("../components/AppHeader", () => ({ AppHeader: () => null }));
vi.mock("../lib/vault/fileBackupRecord", () => ({ getLastFileBackupAt: () => fileAt }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({
    data: queryKey[0] === "escrow-records" ? records : undefined,
    isError: false,
    isLoading: false,
  }),
}));

const deleteEscrow = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
vi.mock("../lib/api", () => ({ deleteEscrow, getAccount: vi.fn(), listEscrow: vi.fn() }));

const { SettingsPage } = await import("./SettingsPage");
const render = () => renderToStaticMarkup(<StaticRouter location="/settings"><SettingsPage /></StaticRouter>);

describe("Settings creates no backups", () => {
  it("offers no way to make one, and no phrase entry field", () => {
    records = [];
    fileAt = null;
    const html = render();
    expect(html).not.toMatch(/Back up this device|Download a new backup|<textarea/);
    expect(html).toContain("We can’t recover your vault.");
    expect(html).toContain("No relay backups.");
  });

  it("still lists an existing relay backup with Remove, and an old file record", () => {
    records = [{ escrowId: "e1", label: "Passkey backup", createdAt: "2026-10-01T00:00:00Z", lastFetchedAt: null }];
    fileAt = "2026-10-02T00:00:00Z";
    const html = render();
    expect(html).toContain("Passkey backup");
    expect(html).toMatch(/>Remove</);
    expect(html).toContain("Encrypted file downloaded");
  });
});

describe("removing an existing backup", () => {
  for (const ok of [true, false]) {
    it(ok ? "Remove calls deleteEscrow with that record" : "a declined confirm deletes nothing", async () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      deleteEscrow.mockClear();
      records = [{ escrowId: "e1", label: null, createdAt: "2026-10-01T00:00:00Z", lastFetchedAt: null }];
      vi.stubGlobal("confirm", () => ok);
      const host = document.createElement("div");
      const root = createRoot(host);
      await act(async () => root.render(<MemoryRouter><SettingsPage /></MemoryRouter>));
      const remove = [...host.querySelectorAll("button")].find((b) => b.textContent === "Remove")!;
      await act(async () => remove.click());
      expect(deleteEscrow.mock.calls.map((c) => c[1])).toEqual(ok ? ["e1"] : []);
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    });
  }
});
