import { lazy, Suspense, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useCrypto } from "../contexts/CryptoContext";
import { useVault } from "../hooks/useVault";
import { LoadError } from "../components/LoadError";
import { getAccount } from "../lib/api";
import { AppHeader } from "../components/AppHeader";
import { toExportJson, toExportMarkdown, exportFilename } from "../lib/export";
import { download } from "../lib/download";
import type { VaultItem } from "../lib/types";
import {
  DEVICE_FORGETS_COPY,
  FORGET_DEVICE_CONFIRM,
  FORGET_DEVICE_FAILED,
  FORGET_DEVICE_SUMMARY,
  NO_RECOVERY_COPY,
  PASSKEY_NOT_BACKUP_COPY,
  PHRASE_NOT_STORED_COPY,
  SIGN_OUT_EVERYWHERE_COPY,
  SIGN_OUT_EVERYWHERE_FAILED,
} from "../lib/recoveryStatusCopy";
import { shownText } from "../lib/pageError";

// Only a build with the connect page has it (vite.config.ts).
const ConnectionsSection = __CONNECT_PAGE__ ? lazy(() => import("../components/ConnectionsSection")) : null;

/** Sensitive-action gate (#323): the file is unencrypted plaintext. */
function confirmThenExport(items: VaultItem[], format: "json" | "md") {
  if (
    !confirm(
      `Export ${items.length} memories as ${format === "json" ? ".json" : ".md"}? The file is UNENCRYPTED — anyone who opens it can read your memories. Keep it somewhere safe.`,
    )
  ) {
    return;
  }
  if (format === "json") {
    download(exportFilename("json"), toExportJson(items), "application/json");
  } else {
    download(exportFilename("md"), toExportMarkdown(items), "text/markdown");
  }
}

/** Ends the sessions of every browser and agent, this one included. */
function SignOutEverywhere() {
  const { signOutEverywhere } = useCrypto();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await signOutEverywhere(); // locks the vault, so this page goes away
    } catch (e) {
      setError(`${SIGN_OUT_EVERYWHERE_FAILED} ${shownText(e)}`);
    }
    setBusy(false);
  };
  return (
    <Section title="Sessions">
      <p>{SIGN_OUT_EVERYWHERE_COPY}</p>
      {error && <p className="mt-2 text-clay-deep">{error}</p>}
      <button
        onClick={() => void run()}
        disabled={busy}
        className="mt-3 rounded-control bg-surface px-4 py-2 text-sm font-semibold text-ink ring-1 ring-hairline hover:ring-clay disabled:opacity-40"
      >
        Sign out everywhere
      </button>
    </Section>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 rounded-card bg-surface p-5 shadow-soft">
      <h2 className="font-display text-lg font-semibold text-ink">{title}</h2>
      <div className="mt-3 text-sm text-ink-muted">{children}</div>
    </section>
  );
}

export function SettingsPage() {
  const { keys, smartAccount, chainId, forgetDevice } = useCrypto();
  const navigate = useNavigate();
  const { data, error } = useVault(keys);
  const items = data?.items ?? [];
  const { data: account } = useQuery({
    queryKey: ["billing", smartAccount],
    queryFn: () => getAccount(keys!),
    enabled: !!keys,
  });
  const [busy, setBusy] = useState(false);
  const [forgetError, setForgetError] = useState<string | null>(null);

  const onForget = async () => {
    if (!confirm(FORGET_DEVICE_CONFIRM)) {
      return;
    }
    setBusy(true);
    setForgetError(null);
    try {
      await forgetDevice();
      navigate("/unlock", { replace: true });
    } catch {
      setForgetError(FORGET_DEVICE_FAILED);
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-warm-white">
      <AppHeader />
      <main className="mx-auto max-w-2xl px-5 py-6">
        <h1 className="font-display text-2xl font-semibold text-ink">Settings</h1>

        <Section title="Account">
          <dl className="space-y-1">
            <div className="flex justify-between">
              <dt>Plan</dt>
              <dd className="font-semibold text-ink">{account?.tier ?? "—"}</dd>
            </div>
            <div className="flex justify-between">
              <dt>Memories this month</dt>
              <dd className="font-semibold text-ink">
                {account?.writes_used ?? "—"}
                {account?.writes_limit ? ` / ${account.writes_limit}` : ""}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>Vault address</dt>
              <dd className="truncate font-mono text-xs text-ink">{smartAccount ?? "—"}</dd>
            </div>
            <div className="flex justify-between">
              <dt>Chain</dt>
              <dd className="font-mono text-xs text-ink">{chainId ?? "—"}</dd>
            </div>
          </dl>
        </Section>

        <Section title="Security & recovery">
          <p>This device is unlocked with a passkey. {PASSKEY_NOT_BACKUP_COPY}</p>
          <p className="mt-2">{PHRASE_NOT_STORED_COPY}</p>
          <p className="mt-2">{DEVICE_FORGETS_COPY}</p>
          <p className="mt-2 font-semibold text-ink">{NO_RECOVERY_COPY}</p>
        </Section>

        {keys?.signIn && <SignOutEverywhere />}

        {ConnectionsSection && (
          <Suspense fallback={null}>
            <ConnectionsSection />
          </Suspense>
        )}

        <Section title="Export">
          <p>
            Download your decrypted memories. The exported file is{" "}
            <span className="font-semibold text-clay-deep">unencrypted</span> — store it somewhere
            safe.
          </p>
          <div className="mt-3 flex gap-2">
            <button
              onClick={() => confirmThenExport(items, "json")}
              disabled={items.length === 0}
              className="rounded-control bg-clay px-4 py-2 text-sm font-semibold text-warm-white hover:bg-clay-deep disabled:opacity-40"
            >
              Export .json
            </button>
            <button
              onClick={() => confirmThenExport(items, "md")}
              disabled={items.length === 0}
              className="rounded-control bg-surface px-4 py-2 text-sm font-semibold text-ink ring-1 ring-hairline hover:ring-clay disabled:opacity-40"
            >
              Export .md
            </button>
          </div>
          <LoadError error={error} />
        </Section>

        {/* Pairing comes here. Before a key bundle is handed out, call registerSession
            once (best effort, auth key from the vault record), also when signed in:
            a bundle cannot register later. */}
        <Section title="Paired agents">
          <p>Pairing an agent (Hermes and others) from the web app is coming soon.</p>
        </Section>

        <section className="mt-6 rounded-card border border-clay/30 bg-surface p-5 shadow-soft">
          <h2 className="font-display text-lg font-semibold text-clay-deep">Danger zone</h2>
          <p className="mt-2 text-sm text-ink-muted">
            {FORGET_DEVICE_SUMMARY}
          </p>
          {forgetError && <p className="mt-2 text-sm text-clay-deep">{forgetError}</p>}
          <button
            onClick={onForget}
            disabled={busy}
            className="mt-3 rounded-control bg-clay-tint px-4 py-2 text-sm font-semibold text-clay-deep hover:bg-clay hover:text-warm-white disabled:opacity-50"
          >
            Forget this device
          </button>
        </section>
      </main>
    </div>
  );
}
