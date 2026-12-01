import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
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
