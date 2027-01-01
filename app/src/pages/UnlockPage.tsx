import { useState, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useCrypto } from "../contexts/CryptoContext";
import { isMnemonicValid } from "../lib/crypto";
import { mapUnlockError } from "../lib/errorTaxonomy";
import { FORGET_DEVICE_CONFIRM, FORGET_DEVICE_DONE, FORGET_DEVICE_FAILED } from "../lib/recoveryStatusCopy";
import type { BootstrapIntent } from "./BootstrapPage";
import { useSignInPause } from "../hooks/useSignInPause";
import { usePasskeyPress } from "../components/usePasskeyPress";

/**
 * Shown before starting a new vault ONLY after a recovery attempt on this
 * device failed — that is the one moment a returning user might be about to
 * create a second, empty vault by mistake. First-time creation from the
 * front door has no confirm (passkey review §4.4).
 */
export const CREATE_AFTER_FAILED_RECOVERY_CONFIRM =
  "Start a new, empty vault instead? Your existing vault isn’t deleted. You can still recover it later with its recovery phrase.";

export function createVaultConfirmMessage(recoveryFailed: boolean): string | null {
  return recoveryFailed ? CREATE_AFTER_FAILED_RECOVERY_CONFIRM : null;
}

/** First screen on a device with no vault: create (primary) or recover (secondary). */
export function NoVaultFrontDoor({ onCreate, onHaveOne }: { onCreate: () => void; onHaveOne: () => void }) {
  return (
    <>
      <h1 className="font-display text-3xl font-semibold text-ink">Your memory, kept safe.</h1>
      <p className="mt-3 text-ink-muted">Encrypted on your device. We can’t read it.</p>
      <div className="mt-8 space-y-3">
        <button
          onClick={onCreate}
          className="w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep"
        >
          Create a vault
        </button>
        <button
          onClick={onHaveOne}
          className="w-full rounded-control bg-surface px-5 py-3 font-semibold text-ink ring-1 ring-hairline transition duration-200 ease-keeper hover:ring-clay"
        >
          I already have one
        </button>
      </div>
    </>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-warm-white px-5 py-12">
      <div className="mx-auto w-full max-w-md animate-page-in">{children}</div>
    </div>
  );
}

function ErrorBanner({ message }: { message: string | null }) {
  if (!message) return null;
  return <p className="mt-4 rounded-control bg-clay-tint px-3 py-2 text-sm text-clay-deep">{message}</p>;
}

export function UnlockPage() {
  const { status, unlock, unlockWithPhrase, forgetDevice, endedReason } = useCrypto();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wait = useSignInPause();
  const { ask, prompt } = usePasskeyPress();
  const [showPhrase, setShowPhrase] = useState(false);
  const [phrase, setPhrase] = useState("");
  // No-vault branch only: front door first, phrase entry behind "I already have one".
  const [noVaultView, setNoVaultView] = useState<"front" | "recover">("front");
  const [forgotten, setForgotten] = useState(false);
  const [recoveryFailed, setRecoveryFailed] = useState(false);

  const goVault = useCallback(() => navigate("/memory", { replace: true }), [navigate]);

  const runGuarded = useCallback(
    async (fn: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await fn();
      } catch (e) {
        setRecoveryFailed(true); // only read on the no-vault branch
        setError(mapUnlockError(e).message);
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  const handlePasskey = useCallback(
    () =>
      runGuarded(async () => {
        await unlock();
        goVault();
      }),
    [runGuarded, unlock, goVault],
  );

  const handlePhrase = useCallback(
    () =>
      runGuarded(async () => {
        await unlockWithPhrase(phrase.trim().toLowerCase(), { reEnrol: true, ask });
        setPhrase("");
        goVault();
      }),
    [runGuarded, phrase, unlockWithPhrase, ask, goVault],
  );

  const handleCreateNew = useCallback(() => {
    const message = createVaultConfirmMessage(recoveryFailed);
    if (message && !confirm(message)) return;
    const state: BootstrapIntent = { intent: "create" };
    navigate("/bootstrap", { state });
  }, [navigate, recoveryFailed]);

  const handleForget = useCallback(async () => {
    if (!confirm(FORGET_DEVICE_CONFIRM)) return;
    setBusy(true);
    setError(null);
    setForgotten(false);
    setPhrase("");
    try {
      await forgetDevice();
      setForgotten(true);
    } catch {
      setError(FORGET_DEVICE_FAILED);
    } finally {
      setBusy(false);
    }
  }, [forgetDevice]);

  const why = endedReason && (
    <p role="status" className="mt-4 rounded-control bg-surface px-3 py-2 text-sm text-ink ring-1 ring-hairline">
      {endedReason}
    </p>
  );

  // On every view: leftovers (an expired or unreadable record) can exist even
  // when this device has no vault to unlock.
  const forget = (
    <>
      {forgotten && <p className="mt-6 text-center text-sm text-ink-muted">{FORGET_DEVICE_DONE}</p>}
      <div className="flex justify-center pt-6">
        <button
          disabled={busy}
          onClick={() => void handleForget()}
          className="text-xs font-semibold text-ink-muted underline decoration-dotted hover:text-ink"
        >
          Forget this device
        </button>
      </div>
    </>
  );

  const phraseEntry = (
    <div className="mt-4">
      {prompt}
      <textarea
        disabled={busy}
        value={phrase}
        onChange={(e) => setPhrase(e.target.value)}
        rows={3}
        placeholder="twelve words separated by spaces"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="w-full rounded-card bg-surface px-4 py-3 font-mono text-sm text-ink ring-1 ring-hairline focus:outline-none focus:ring-2 focus:ring-clay"
      />
      <button
        disabled={busy || wait !== null || !isMnemonicValid(phrase)}
        onClick={handlePhrase}
        className="mt-4 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40"
      >
        {busy ? "Restoring…" : (wait ?? "Restore & enrol passkey")}
      </button>
      <button
        disabled={busy}
        onClick={() => {
          setError(null);
          setPhrase("");
          setShowPhrase(false);
          setNoVaultView("front"); // only read on the no-vault branch
        }}
        className="mt-2 w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
      >
        Back
      </button>
    </div>
  );

  // ---- no local VaultRecord: front door, then phrase entry ----
  if (status === "no-vault" && noVaultView === "front") {
    return (
      <Shell>
        <NoVaultFrontDoor onCreate={handleCreateNew} onHaveOne={() => setNoVaultView("recover")} />
        {why}
        <ErrorBanner message={error} />
        {forget}
      </Shell>
    );
  }

  if (status === "no-vault") {
    return (
      <Shell>
        <h1 className="font-display text-3xl font-semibold text-ink">Welcome back.</h1>
        <p className="mt-3 text-ink-muted">
          Enter your recovery phrase to open your vault on this device. This device will enrol its own
          passkey.
        </p>
        {why}
        <ErrorBanner message={error} />
        {phraseEntry}
        <div className="flex justify-center pt-2">
          <button
            disabled={busy}
            onClick={handleCreateNew}
            className="text-xs font-semibold text-ink-muted underline decoration-dotted hover:text-ink"
          >
            Create a new vault instead
          </button>
        </div>
        {forget}
      </Shell>
    );
  }

  // ---- status === "locked": local VaultRecord present on this device ----
  return (
    <Shell>
      <h1 className="font-display text-3xl font-semibold text-ink">Welcome back.</h1>
      <p className="mt-3 text-ink-muted">Unlock your vault with your passkey.</p>

      {why}

      <ErrorBanner message={error} />

      {!showPhrase ? (
        <div className="mt-8 space-y-3">
          <button
            disabled={busy || wait !== null}
            onClick={handlePasskey}
            className="w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:opacity-50"
          >
            {busy ? "Unlocking…" : (wait ?? "Unlock with passkey")}
          </button>
          <button
            disabled={busy}
            onClick={() => {
              setError(null);
              setShowPhrase(true);
            }}
            className="w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
          >
            Use recovery phrase instead
          </button>
        </div>
      ) : (
        <div className="mt-8">
          <p className="text-ink-muted">
            New device or lost passkey? Enter your recovery phrase. This device will enrol a fresh
            passkey.
          </p>
          {phraseEntry}
        </div>
      )}
      {forget}
    </Shell>
  );
}
