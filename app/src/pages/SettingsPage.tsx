import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCrypto } from "../contexts/CryptoContext";
import { useVault } from "../hooks/useVault";
import { getAccount, listEscrow, deleteEscrow, type EscrowRecordMeta } from "../lib/api";
import { AppHeader } from "../components/AppHeader";
import { toExportJson, toExportMarkdown, exportFilename } from "../lib/export";
import { download } from "../lib/download";
import { getLastFileBackupAt } from "../lib/vault/fileBackupRecord";
import type { VaultItem } from "../lib/types";
import {
  recoveryPhraseStatus,
  FORGET_DEVICE_CONFIRM,
  SETTINGS_NO_RECOVERY_COPY,
  PASSKEY_NOT_BACKUP_COPY,
} from "../lib/recoveryStatusCopy";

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

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 rounded-card bg-surface p-5 shadow-soft">
      <h2 className="font-display text-lg font-semibold text-ink">{title}</h2>
      <div className="mt-3 text-sm text-ink-muted">{children}</div>
    </section>
  );
}

function formatDate(iso: string | null): string {
  if (!iso) return "never";
  try {
    return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
  } catch {
    return iso;
  }
}

/** Relay backups for the unlocked vault. Shared (same query key) by both Settings sections. */
function useEscrowRecords() {
  const { keys, smartAccount } = useCrypto();
  return useQuery({
    queryKey: ["escrow-records", smartAccount],
    queryFn: () => listEscrow(keys!),
    enabled: !!keys,
    retry: false,
  });
}

function PasskeysAndBackupSection() {
  const { keys, smartAccount } = useCrypto();
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data: records, isError: recordsErrored, isLoading: recordsLoading } = useEscrowRecords();

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["escrow-records", smartAccount] });

  const onRemove = async (record: EscrowRecordMeta) => {
    if (
      !confirm(
        "Remove this backup?\n\nYou won’t be able to recover your vault with that passkey any more. Make sure you have your written recovery phrase first.",
      )
    ) {
      return;
    }
    setBusyId(record.escrowId);
    try {
      await deleteEscrow(keys!, record.escrowId);
      await invalidate();
    } finally {
      setBusyId(null);
    }
  };

  const lastFileBackup = smartAccount ? getLastFileBackupAt(smartAccount) : null;

  return (
    <Section title="Existing backups">
      <p>
        TotalReclaw no longer makes backups of recovery phrases. Any backup you already have still
        works for now. Check that you have your written recovery phrase before you remove one.
      </p>
      <p className="mt-2 text-xs">
        We can’t show which row belongs to which device — the relay only knows labels, and a row’s
        handle is only derivable by its own passkey. Dates usually identify them well enough. If it’s
        genuinely ambiguous, remove one only if you have your written recovery phrase.
      </p>

      <ul className="mt-3 space-y-2">
        {(records ?? []).map((r) => (
          <li key={r.escrowId} className="flex items-center justify-between gap-3 text-xs">
            <span>
              {r.label ?? "Passkey backup"} · added {formatDate(r.createdAt)} · last used{" "}
              {formatDate(r.lastFetchedAt)}
            </span>
            <button
              disabled={busyId === r.escrowId}
              onClick={() => onRemove(r)}
              className="shrink-0 rounded-control px-2 py-1 font-semibold text-clay-deep hover:bg-clay-tint disabled:opacity-50"
            >
              Remove
            </button>
          </li>
        ))}
        {recordsLoading && <li className="text-xs text-ink-muted">Loading…</li>}
        {recordsErrored && (
          <li className="text-xs text-ink-muted">Couldn’t reach TotalReclaw to check your backups.</li>
        )}
        {!recordsLoading && !recordsErrored && records?.length === 0 && (
          <li className="text-xs text-ink-muted">No relay backups.</li>
        )}
      </ul>

      {lastFileBackup && (
        <p className="mt-4 text-xs">
          Encrypted file downloaded:{" "}
          <span className="font-semibold text-ink">{formatDate(lastFileBackup)}</span>
          <span className="text-ink-muted"> — it still works for now, with the passkey that made it.</span>
        </p>
      )}
    </Section>
  );
}

export function SettingsPage() {
  const { keys, smartAccount, chainId, forgetDevice } = useCrypto();
  const navigate = useNavigate();
  const { data } = useVault(keys);
  const items = data?.items ?? [];
  const { data: account } = useQuery({
    queryKey: ["billing", smartAccount],
    queryFn: () => getAccount(keys!),
    enabled: !!keys,
  });
  const [busy, setBusy] = useState(false);
  const { data: escrowRecords } = useEscrowRecords();
  const phraseStatus = recoveryPhraseStatus({
    relayBackups: escrowRecords ? escrowRecords.length : null,
    fileBackupAt: smartAccount ? getLastFileBackupAt(smartAccount) : null,
  });

  const onForget = async () => {
    if (!confirm(FORGET_DEVICE_CONFIRM)) {
      return;
    }
    setBusy(true);
    await forgetDevice();
    navigate("/unlock", { replace: true });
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
          <p className="mt-2">{phraseStatus}</p>
          <p className="mt-2 font-semibold text-ink">{SETTINGS_NO_RECOVERY_COPY}</p>
        </Section>

        <PasskeysAndBackupSection />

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
        </Section>

        <Section title="Paired agents">
          <p>Pairing an agent (Hermes and others) from the web app is coming soon.</p>
        </Section>

        <section className="mt-6 rounded-card border border-clay/30 bg-surface p-5 shadow-soft">
          <h2 className="font-display text-lg font-semibold text-clay-deep">Danger zone</h2>
          <p className="mt-2 text-sm text-ink-muted">
            Forget this device — removes the encrypted keys from this browser only. Your on-chain
            vault is untouched.
          </p>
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
