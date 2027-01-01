import { useState, useEffect, useCallback } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useCrypto } from "../contexts/CryptoContext";
import { isMnemonicValid } from "../lib/crypto";
import { assessPasskeySupport, currentPasskeyPlatform, type PasskeySupport } from "../lib/auth/prf-support";
import { PrfUnsupportedError } from "../lib/auth/passkey";
import { pickPositions } from "../lib/pickPositions";
import { NO_RECOVERY_COPY, PASSKEY_NOT_BACKUP_COPY } from "../lib/recoveryStatusCopy";
import { useSignInPause } from "../hooks/useSignInPause";
import { usePasskeyPress } from "../components/usePasskeyPress";
import {
  PasskeyAdvisoryNotice,
  PasskeyEnrolFailedNotice,
  PasskeyUnsupportedNotice,
} from "../components/PasskeySupportNotice";
import { shownText } from "../lib/pageError";

type Step =
  | "checking"
  | "unsupported"
  | "enrol-failed"
  | "setup-failed"
  | "advisory"
  | "choose"
  | "show-phrase"
  | "confirm-backup"
  | "import"
  | "working";

export const PHRASE_WORDS = 12;
/** How many of them the user types back, at random positions (Pedro, 2026-12-02). */
export const CHECKED_WORDS = 4;

/** The words in typed or pasted text: case, line breaks and "1." numbering don't matter. */
function splitWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-warm-white px-5 py-12">
      <div className="mx-auto w-full max-w-md animate-page-in">{children}</div>
    </div>
  );
}

/**
 * Router state the /unlock front door passes when the user picked "Create a
 * vault", so this page skips its own create-or-restore choice.
 */
export type BootstrapIntent = { intent?: "create" };

/**
 * Where the browser check sends the user (support matrix §5.2): a hard block,
 * before any phrase exists, whenever the browser can say for certain that PRF
 * won't work (see `assessPasskeySupport`); an advisory, with "Continue
 * anyway", when that's unknown and no built-in passkey was reported;
 * otherwise straight on — to the new phrase if the front door already chose
 * "Create a vault", else to the create-or-restore choice.
 */
export function stepAfterSupportCheck(
  support: PasskeySupport,
  wantsCreate: boolean,
): "unsupported" | "advisory" | "create" | "choose" {
  if (support === "blocked") return "unsupported";
  if (support === "advisory") return "advisory";
  return wantsCreate ? "create" : "choose";
}

/**
 * Where a failed bootstrap sends the user. PRF missing at enrolment comes
 * AFTER they wrote down a phrase, so it gets a recoverable screen (retry with
 * another passkey, keep the phrase) rather than the bare pre-gate block. Any
 * other failure (cancelled prompt, relay down, storage error) also keeps the
 * phrase: the user wrote it down, so nothing may silently replace it.
 */
export function stepAfterBootstrapError(e: unknown): "enrol-failed" | "setup-failed" {
  return e instanceof PrfUnsupportedError ? "enrol-failed" : "setup-failed";
}

/** Starting over is the ONLY way to discard a phrase after a failed setup. */
export const START_OVER_NEW_PHRASE_CONFIRM =
  "Start over?\n\nThe phrase you wrote down was not used: it will not open the vault you create next. Throw that copy away, and write down the new phrase if you create a vault.";
export const START_OVER_IMPORTED_CONFIRM =
  "Start over?\n\nThe phrase you entered was not used on this device. The vault it belongs to is not affected, so keep your written copy.";

export function BootstrapPage() {
  const { generatePhrase, bootstrap } = useCrypto();
  const navigate = useNavigate();
  const location = useLocation();
  const wantsCreate = (location.state as BootstrapIntent | null)?.intent === "create";
  const platform = currentPasskeyPlatform();
  const [step, setStep] = useState<Step>("checking");
  const wait = useSignInPause();
  const { ask, prompt } = usePasskeyPress();
  const [phrase, setPhrase] = useState("");
  const [positions, setPositions] = useState<number[]>([]);
  const [answers, setAnswers] = useState<Record<number, string>>({}); // by position
  const [checked, setChecked] = useState(false); // a box was left since the last change
  const [severalWords, setSeveralWords] = useState(false);
  const [imported, setImported] = useState(false);
  const [importValue, setImportValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const words = phrase ? phrase.trim().split(/\s+/) : [];

  const goVault = useCallback(() => navigate("/memory", { replace: true }), [navigate]);

  /** Drop every copy of the phrase this page holds. */
  const clearPhrase = useCallback(() => {
    setPhrase("");
    setImportValue("");
    setAnswers({});
    setChecked(false);
    setSeveralWords(false);
  }, []);

  const doBootstrap = useCallback(
    async (mnemonic: string) => {
      setStep("working");
      setError(null);
      try {
        await bootstrap({ mnemonic, ask });
        clearPhrase();
        goVault();
      } catch (e) {
        const next = stepAfterBootstrapError(e);
        if (next === "setup-failed") setError(shownText(e));
        setStep(next);
      }
    },
    [bootstrap, ask, clearPhrase, goVault],
  );

  const startCreate = useCallback(() => {
    const p = generatePhrase();
    setPhrase(p);
    setImported(false);
    setAnswers({});
    setChecked(false);
    setSeveralWords(false);
    setError(null);
    setStep("show-phrase");
  }, [generatePhrase]);

  // After the browser check passes (or the user accepts the advisory): go
  // straight to the phrase when they already chose "Create a vault".
  const afterSupportCheck = useCallback(() => {
    if (stepAfterSupportCheck("ok", wantsCreate) === "create") startCreate();
    else setStep("choose");
  }, [wantsCreate, startCreate]);

  // Support-matrix §5.2 pre-gate. Definitive "no PRF" blocks here, before any
  // phrase; "advisory" warns but lets the user go on. The enrol-time PRF check
  // stays authoritative (PrfUnsupportedError → "enrol-failed").
  useEffect(() => {
    let cancelled = false;
    void assessPasskeySupport(platform).then((support) => {
      if (cancelled) return;
      const next = stepAfterSupportCheck(support, wantsCreate);
      if (next === "create") startCreate();
      else setStep(next);
    });
    return () => {
      cancelled = true;
    };
    // Run once on mount: the check is not re-run if the intent changes.
  }, []);

  const beginBackupCheck = useCallback(() => {
    // New positions every time the user comes from the phrase.
    setPositions((prev) => pickPositions(PHRASE_WORDS, CHECKED_WORDS, prev));
    setAnswers({});
    setChecked(false);
    setSeveralWords(false);
    setStep("confirm-backup");
  }, []);

  const backupOk =
    words.length === PHRASE_WORDS &&
    positions.length === CHECKED_WORDS &&
    positions.every((p) => splitWords(answers[p] ?? "").join(" ") === words[p]);
  // One message for all boxes, and only once all are filled: naming the wrong
  // one would let someone find the words one at a time.
  const mismatch = checked && !backupOk && positions.every((p) => splitWords(answers[p] ?? "").length > 0);

  /** Fill one box. Several words fill nothing. */
  const answer = (p: number, value: string) => {
    const several = splitWords(value).length > 1;
    setSeveralWords(several);
    if (several) return;
    setChecked(false);
    setAnswers((a) => ({ ...a, [p]: value }));
  };

  // ---- render ----

  if (step === "checking") {
    return (
      <Shell>
        <p className="text-center text-sm text-ink-muted">Checking your browser…</p>
      </Shell>
    );
  }

  if (step === "unsupported") {
    return (
      <Shell>
        <PasskeyUnsupportedNotice platform={platform} />
      </Shell>
    );
  }

  if (step === "enrol-failed") {
    return (
      <Shell>
        <PasskeyEnrolFailedNotice platform={platform} onRetry={() => void doBootstrap(phrase)} />
      </Shell>
    );
  }

  if (step === "setup-failed") {
    return (
      <Shell>
        <h1 className="font-display text-2xl font-semibold text-ink">Your vault isn’t set up yet</h1>
        {error && <p className="mt-4 rounded-control bg-clay-tint px-3 py-2 text-sm text-clay-deep">{error}</p>}
        <p className="mt-3 text-ink-muted">
          Keep the recovery phrase you {imported ? "entered" : "wrote down"}. Trying again uses the same phrase.
          Don’t close or reload this page.
        </p>
        <button
          disabled={wait !== null}
          onClick={() => void doBootstrap(phrase)}
          className="mt-6 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40"
        >
          {wait ?? "Try again"}
        </button>
        <button
          onClick={() => {
            if (!confirm(imported ? START_OVER_IMPORTED_CONFIRM : START_OVER_NEW_PHRASE_CONFIRM)) return;
            clearPhrase();
            setError(null);
            setStep("choose");
          }}
          className="mt-2 w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
        >
          Start over
        </button>
      </Shell>
    );
  }

  if (step === "advisory") {
    return (
      <Shell>
        <PasskeyAdvisoryNotice platform={platform} onContinue={afterSupportCheck} />
      </Shell>
    );
  }

  if (step === "working") {
    return (
      <Shell>
        <p className="text-center text-ink-muted">
          Setting up your vault… confirm with your device when prompted.
        </p>
        {prompt}
      </Shell>
    );
  }

  if (step === "choose") {
    return (
      <Shell>
        <h1 className="font-display text-3xl font-semibold text-ink">Your memory, kept safe.</h1>
        <p className="mt-3 text-ink-muted">
          Encrypted on your device. We can’t read it. Create a new vault, or restore one you already
          have.
        </p>
        {error && <p className="mt-4 rounded-control bg-clay-tint px-3 py-2 text-sm text-clay-deep">{error}</p>}
        <div className="mt-8 space-y-3">
          <button
            onClick={startCreate}
            className="w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep"
          >
            Create a new vault
          </button>
          <button
            onClick={() => {
              setError(null);
              setStep("import");
            }}
            className="w-full rounded-control bg-surface px-5 py-3 font-semibold text-ink ring-1 ring-hairline transition duration-200 ease-keeper hover:ring-clay"
          >
            I have a recovery phrase
          </button>
        </div>
      </Shell>
    );
  }

  if (step === "show-phrase") {
    return (
      <Shell>
        <h1 className="font-display text-2xl font-semibold text-ink">Write this down</h1>
        <p className="mt-2 text-ink-muted">
          {NO_RECOVERY_COPY} Keep it somewhere safe and private. Check every word of your copy against this list before you go on.
        </p>
        <p className="mt-2 text-ink-muted">{PASSKEY_NOT_BACKUP_COPY}</p>
        <ol className="mt-6 grid grid-cols-2 gap-2 rounded-card bg-surface p-4 shadow-soft">
          {words.map((w, i) => (
            <li key={i} className="flex items-baseline gap-2 font-mono text-sm text-ink">
              <span className="w-5 shrink-0 text-right text-ink-muted">{i + 1}</span>
              <span>{w}</span>
            </li>
          ))}
        </ol>
        <button
          onClick={beginBackupCheck}
          className="mt-6 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep"
        >
          I’ve written it down
        </button>
      </Shell>
    );
  }

  if (step === "confirm-backup") {
    return (
      <Shell>
        <h1 className="font-display text-2xl font-semibold text-ink">Confirm your recovery phrase</h1>
        <p className="mt-2 text-ink-muted">
          Type these {CHECKED_WORDS} words from your own copy. This checks only these {CHECKED_WORDS} words, so also
          check every word of your copy yourself: go back and compare it with the list.
        </p>
        <p className="mt-2 font-semibold text-ink">
          There is no backup. A lost or wrongly saved phrase cannot be recovered.
        </p>
        <div className="mt-6 space-y-4">
          {positions.map((p) => (
            <label key={p} className="block">
              <span className="text-sm font-semibold text-ink-muted">Word #{p + 1}</span>
              <input
                value={answers[p] ?? ""}
                onChange={(e) => answer(p, e.target.value)}
                onPaste={(e) => {
                  // Read here: an <input> would join pasted lines into one word.
                  const several = splitWords(e.clipboardData.getData("text")).length > 1;
                  setSeveralWords(several);
                  if (several) e.preventDefault();
                }}
                onBlur={() => setChecked(true)}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                className="mt-1 w-full rounded-control bg-surface px-4 py-3 font-mono text-ink ring-1 ring-hairline focus:outline-none focus:ring-2 focus:ring-clay"
              />
            </label>
          ))}
        </div>
        {severalWords && (
          <p role="alert" className="mt-4 text-sm text-clay-deep">
            Each box takes one word. Nothing was filled in.
          </p>
        )}
        {mismatch && (
          <p role="alert" className="mt-4 text-sm text-clay-deep">
            At least one word doesn’t match. Check your copy, or go back to see the phrase again.
          </p>
        )}
        <button
          disabled={!backupOk}
          onClick={() => void doBootstrap(phrase)}
          className="mt-6 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40"
        >
          Continue
        </button>
        <button
          onClick={() => setStep("show-phrase")}
          className="mt-2 w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
        >
          Show the phrase again
        </button>
      </Shell>
    );
  }

  // step === "import"
  const importValid = isMnemonicValid(importValue);
  return (
    <Shell>
      <h1 className="font-display text-2xl font-semibold text-ink">Restore your vault</h1>
      <p className="mt-2 text-ink-muted">
        Enter your recovery phrase. This device will enrol its own passkey, so you won’t need to type
        the phrase each time you unlock. {PASSKEY_NOT_BACKUP_COPY}
      </p>
      {error && <p className="mt-4 rounded-control bg-clay-tint px-3 py-2 text-sm text-clay-deep">{error}</p>}
      <textarea
        value={importValue}
        onChange={(e) => setImportValue(e.target.value)}
        rows={3}
        placeholder="twelve words separated by spaces"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="mt-6 w-full rounded-card bg-surface px-4 py-3 font-mono text-sm text-ink ring-1 ring-hairline focus:outline-none focus:ring-2 focus:ring-clay"
      />
      <button
        disabled={!importValid}
        onClick={() => {
          // Kept so a failed setup can be retried with the same phrase.
          const mnemonic = importValue.trim().toLowerCase();
          setPhrase(mnemonic);
          setImportValue(""); // `phrase` is the one copy kept for a retry
          setImported(true);
          void doBootstrap(mnemonic);
        }}
        className="mt-4 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40"
      >
        Restore vault
      </button>
      <button
        onClick={() => {
          setError(null);
          setStep("choose");
        }}
        className="mt-2 w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
      >
        Back
      </button>
    </Shell>
  );
}
