/**
 * `/connect`: connect an assistant to a vault through our server. Only a
 * staging build contains this page (vite.config.ts).
 *
 * L3 — phrase-safety. The server is checked before anything is asked. The
 * phrase stays in this component's state and goes nowhere; the server gets
 * keys, encrypted to the key in its checked proof. Errors show the page's own
 * sentences only.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CHECKED_WORDS, ConfirmPhrase, PHRASE_WORDS, ShowPhrase } from "../components/PhraseBackup";
import { useCrypto } from "../contexts/CryptoContext";
import { getServerUrl } from "../lib/api";
import { PrfUnsupportedError } from "../lib/auth/passkey";
import { usePasskeyPress } from "../components/usePasskeyPress";
import { runAttestationCheck } from "../lib/connect/check";
import { connectProfileFor, mayReceiveOwnerKey, parseConnectFragment } from "../lib/connect/config";
import { normalizeMnemonic } from "../lib/connect/bundle";
import {
  drop,
  fromNewPhrase,
  fromPhrase,
  fromSavedVault,
  hand,
  savedVault,
  type Handover,
  type HandOutcome,
  type SavedVault,
  type ServerKeyAccount,
} from "../lib/connect/handover";
import type { Consent } from "../lib/connect/grantKey";
import { continueUrl } from "../lib/connect/send";
import * as T from "../lib/connect/texts";
import type { ConnectProfile, ConnectTarget, VerifiedEnclave, VerifyError } from "../lib/connect/types";
import { shownText } from "../lib/pageError";
import { pickPositions } from "../lib/pickPositions";

type View =
  | { step: "checking" }
  | { step: "stopped"; sentence: string }
  | { step: "passkey" }
  | { step: "phrase" }
  | { step: "new-show" }
  | { step: "new-check" }
  /** Only sending is left for the new vault; `notSaved` when no passkey holds it. */
  | { step: "new-ready"; notSaved?: boolean }
  | { step: "question"; sentences: string[] }
  /** The server takes a new vault with a code only; `back` is where the send came from. */
  | { step: "invitation"; back: View }
  /** Before a new server key; `upgrade` when the account is upgraded first. */
  | { step: "consent"; back: View; upgrade: boolean }
  /** Something has to happen on the chain first, and did not yet. */
  | { step: "retry"; back: View; sentence: string }
  | { step: "connecting" };

interface Props {
  /** For tests. The page in the app takes the profile of its build. */
  profile?: ConnectProfile | null;
  goTo?: (url: string) => void;
}

const WAIT_LIMIT_MS = 30 * 60_000;

const leave = (url: string) => window.location.assign(url);

function refusalSentence({ code, detail }: VerifyError): string {
  if (code === "bad-link" || code === "link-dead") return T.DEAD_LINK;
  console.error(`TotalReclaw: C1: ${code} ${(detail ?? "").slice(0, 300)}`);
  return code === "clock-skew" ? T.CLOCK_WRONG : T.CHECK_FAILED;
}

const primary =
  "w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40";
const quiet = "w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink";

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="min-h-screen bg-warm-white px-5 py-12">
      <div className="mx-auto w-full max-w-md animate-page-in">
        <h1 className="font-display text-3xl font-semibold text-ink">{title}</h1>
        {children}
      </div>
    </div>
  );
}

export function ConnectPage({ profile = connectProfileFor(getServerUrl()), goTo = leave }: Props) {
  const [view, setView] = useState<View>({ step: "checking" });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [phrase, setPhrase] = useState("");
  const [code, setCode] = useState("");
  const [saved, setSaved] = useState<SavedVault | null>(null);
  const [positions, setPositions] = useState<number[]>([]);
  /** Saving the new vault failed: connecting without it is offered. */
  const [saveFailed, setSaveFailed] = useState(false);
  const { generatePhrase, bootstrap } = useCrypto();
  const { ask, prompt } = usePasskeyPress();
  const checked = useRef<{
    enclave: VerifiedEnclave;
    target: ConnectTarget;
    chainId: number;
    ownerKeyAccounts: readonly string[] | null;
    account: ServerKeyAccount | undefined;
  } | null>(null);
  /** What waits for the answer to the question, or for the invitation code. */
  const waiting = useRef<Handover | null>(null);
  const closed = useRef(false);
  /** A send got no answer: the server may have taken the keys all the same. */
  const lostAnswer = useRef(false);
  const started = useRef(false);

  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
      if (waiting.current) drop(waiting.current);
    };
  }, []);

  /** Nothing waits on a page that is gone: a late answer drops the keys. */
  const keep = useCallback((handover: Handover) => {
    if (closed.current) drop(handover);
    else waiting.current = handover;
  }, []);

  // The sign-in at the server does not last longer than this, so neither do the keys.
  useEffect(() => {
    if (view.step !== "invitation" && view.step !== "question" && view.step !== "consent" && view.step !== "retry") return;
    const newVault = view.step !== "question" && view.back.step === "new-ready";
    const timer = setTimeout(() => {
      if (!waiting.current) return; // being sent
      drop(waiting.current);
      waiting.current = null;
      const late = T.tookTooLong(checked.current!.enclave.assistant);
      setError(null);
      setView({ step: "stopped", sentence: newVault ? `${late} ${T.KEEP_NEW_PHRASE}` : late });
    }, WAIT_LIMIT_MS);
    return () => clearTimeout(timer);
  }, [view]);

  useEffect(() => {
    // The link is read once, and then taken out of the address bar.
    if (started.current) return;
    started.current = true;
    const hash = window.location.hash;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    const stop = (sentence: string) => setView({ step: "stopped", sentence });
    void (async () => {
      if (!profile) return stop(T.DEAD_LINK);
      const target = parseConnectFragment(hash, profile);
      if (!target.ok) return stop(refusalSentence(target.error));
      const result = await runAttestationCheck(target.value, profile);
      if (!result.ok) return stop(refusalSentence(result.error));
      const { chainId, ownerKeyAccounts, dataContract, accountImplementation } = profile;
      const account = accountImplementation ? { chainId, dataContract, implementation: accountImplementation } : undefined;
      checked.current = { enclave: result.value, target: target.value, chainId, ownerKeyAccounts, account };
      const vault = await savedVault().catch(() => null);
      setSaved(vault);
      setView({ step: vault?.usable ? "passkey" : "phrase" });
    })().catch((e) => stop(refusalSentence({ code: "attestation-unreachable", detail: String(e) })));
  }, [profile]);

  const send = useCallback(
    async (handover: Handover, back: View, invitation?: string) => {
      // The page may be gone while the keys were made: then nothing is sent.
      if (closed.current) return drop(handover);
      const { enclave, target, ownerKeyAccounts, account } = checked.current!;
      setView({ step: "connecting" });
      const left = () => closed.current;
      const outcome = await hand(enclave, handover, ownerKeyAccounts, invitation, left, account).catch(
        (e): HandOutcome => {
          console.error(`TotalReclaw: C2: ${String(e).slice(0, 200)}`);
          return { ok: false, failure: "rejected" };
        },
      );
      // A page that is gone takes the browser nowhere.
      if (outcome.ok) {
        setPhrase("");
        if (!closed.current) goTo(continueUrl(target, outcome.continueToken));
        return;
      }
      if (outcome.unanswered) lostAnswer.current = true;
      if (outcome.waits) {
        // The keys wait; the phrase is not needed any more.
        keep(handover);
        setPhrase("");
        if (outcome.failure === "needs-consent") return setView({ step: "consent", back, upgrade: true });
        if (outcome.failure === "needs-key-consent") return setView({ step: "consent", back, upgrade: false });
        if (outcome.failure === "not-added") return setView({ step: "retry", back, sentence: T.KEY_NOT_ADDED });
        if (outcome.failure === "not-on-chain") return setView({ step: "retry", back, sentence: T.KEY_NOT_SEEN });
        if (outcome.failure === "busy") return setView({ step: "retry", back, sentence: T.SERVER_BUSY });
        if (outcome.failure === "unreachable" && outcome.keysSent) {
          return setView({ step: "retry", back, sentence: T.UNREACHABLE });
        }
        setView({ step: "invitation", back });
        if (outcome.failure === "invitation-refused") setError(T.INVITATION_NOT_VALID);
        if (outcome.failure === "not-a-code") setError(T.INVITATION_FORM);
        if (outcome.failure === "unreachable") setError(T.UNREACHABLE);
        return;
      }
      if (outcome.failure === "unreachable") {
        setView(back);
        setError(T.UNREACHABLE);
        return;
      }
      const name = enclave.assistant;
      let sentence = T.connectFailed(name);
      // After a lost answer the browser never went back to the server, so
      // "already connected" would not be true: the user has to start again.
      if (outcome.failure === "not-a-test-account") sentence = T.TEST_PAGE;
      else if (outcome.failure === "already" && !lostAnswer.current) sentence = T.alreadyConnected(name);
      else if (outcome.failure === "gone") sentence = T.tookTooLong(name);
      else if (outcome.failure === "too-many-tries") sentence = T.tooManyTries(name);
      else if (outcome.failure === "full") sentence = T.FULL;
      else if (outcome.failure === "stopped") sentence = T.VAULT_STOPPED;
      else if (outcome.failure === "list-full") sentence = T.keyListFull(name);
      else if (outcome.failure === "daily-limit") sentence = T.KEYS_DAILY_LIMIT;
      else console.error(`TotalReclaw: C2: the server answered ${outcome.status}`);
      setPhrase("");
      // After a new vault, whatever went wrong: the phrase is still the way back.
      if (back.step === "new-ready" && !sentence.includes(T.KEEP_NEW_PHRASE)) sentence += ` ${T.KEEP_NEW_PHRASE}`;
      setView({ step: "stopped", sentence });
    },
    [goTo, keep],
  );

  const guarded = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(shownText(e));
    } finally {
      setBusy(false);
    }
  }, []);

  /** For an account that is not on the test list the page ends here. */
  const notATestAccount = (smartAccount: string): boolean => {
    if (mayReceiveOwnerKey(checked.current!.ownerKeyAccounts, smartAccount)) return false;
    setPhrase("");
    setView({ step: "stopped", sentence: T.TEST_PAGE });
    return true;
  };

  const withPasskey = () =>
    guarded(async () => {
      // Before the passkey step: nothing to unlock for a page that will send nothing.
      if (notATestAccount(saved!.record.smart_account)) return;
      await send(await fromSavedVault(saved!.record, checked.current!.enclave), { step: "passkey" });
    });

  const withPhrase = () =>
    guarded(async () => {
      const normalized = normalizeMnemonic(phrase);
      if (!normalized) {
        setError(T.NOT_A_PHRASE);
        return;
      }
      const { chainId, enclave } = checked.current!;
      const opened = await fromPhrase(normalized, chainId, enclave);
      if (notATestAccount(opened.smartAccount)) return drop(opened);
      const sentences: string[] = [];
      if (saved && saved.record.smart_account.toLowerCase() !== opened.smartAccount.toLowerCase()) {
        sentences.push(T.OTHER_VAULT);
      }
      if (!opened.hasMemories) sentences.push(T.NO_MEMORIES);
      if (sentences.length) {
        keep(opened);
        setView({ step: "question", sentences });
        return;
      }
      await send(opened, { step: "phrase" });
    });

  const startNew = () => {
    setError(null);
    setSaveFailed(false);
    setPhrase(generatePhrase());
    setView({ step: "new-show" });
  };

  const checkNew = () => {
    setPositions((previous) => pickPositions(PHRASE_WORDS, CHECKED_WORDS, previous));
    setView({ step: "new-check" });
  };

  const sendNew = async (notSaved = false) =>
    send(await fromNewPhrase(phrase, checked.current!.chainId, checked.current!.enclave), { step: "new-ready", notSaved });

  const createVault = () =>
    guarded(async () => {
      // Saved here with a passkey where the browser can; connected either way,
      // but never without saying that nothing was saved.
      setSaveFailed(false);
      try {
        await bootstrap({ mnemonic: phrase, chainId: checked.current!.chainId, ask });
      } catch (e) {
        if (e instanceof PrfUnsupportedError) return setView({ step: "new-ready", notSaved: true });
        setSaveFailed(true);
        throw e;
      }
      setView({ step: "new-ready" });
      await sendNew();
    });

  const connectAnyway = () =>
    guarded(async () => {
      const handover = waiting.current;
      waiting.current = null;
      if (handover) await send(handover, { step: "phrase" });
    });

  const withCode = (back: View) =>
    guarded(async () => {
      const handover = waiting.current;
      waiting.current = null;
      if (handover) await send(handover, back, code);
    });

  /** What waits goes again: after an agreement to the upgrade, or another try. */
  const again = (back: View, consented?: Consent) =>
    guarded(async () => {
      const handover = waiting.current;
      waiting.current = null;
      if (!handover) return;
      if (consented) handover.consented = consented;
      await send(handover, back);
    });

  const changePhrase = () => {
    if (waiting.current) drop(waiting.current);
    waiting.current = null;
    setView({ step: "phrase" });
  };

  const go = (step: "passkey" | "phrase") => {
    setError(null);
    setPhrase("");
    setView({ step });
  };

  // Known once the server is checked.
  const name = checked.current?.enclave.assistant;
  const heading = name ? T.title(name) : T.TITLE_BEFORE_CHECK;

  if (view.step === "checking" || view.step === "stopped" || !name) {
    return (
      <Shell title={heading}>
        <p role="status" className="mt-4 text-ink">
          {view.step === "stopped" ? view.sentence : T.CHECKING}
        </p>
      </Shell>
    );
  }

  return (
    <Shell title={heading}>
      <p className="mt-4 text-ink">{T.whatItCanDo(name)}</p>
      <p className="mt-3 text-ink">{T.notEndToEnd(name)}</p>
      <p className="mt-3 font-semibold text-ink">{T.onlyIfYouStarted(name)}</p>
      <p className="mt-3 text-sm text-ink-muted">{T.howToEnd(name)}</p>

      {error && <p className="mt-4 rounded-control bg-clay-tint px-3 py-2 text-sm text-clay-deep">{error}</p>}
      {prompt}

      {view.step === "connecting" && (
        <p role="status" className="mt-8 text-center text-ink-muted">
          {checked.current?.enclave.sessionKey ? T.ADDING_KEY : T.CONNECTING}
        </p>
      )}

      {view.step === "passkey" && (
        <div className="mt-8 space-y-3">
          <button disabled={busy} onClick={() => void withPasskey()} className={primary}>
            {T.CONNECT_WITH_PASSKEY}
          </button>
          <button disabled={busy} onClick={() => go("phrase")} className={quiet}>
            {T.USE_PHRASE}
          </button>
        </div>
      )}

      {view.step === "phrase" && (
        <div className="mt-8">
          <label className="block text-sm font-semibold text-ink" htmlFor="connect-phrase">
            {T.PHRASE_LABEL}
          </label>
          <textarea
            id="connect-phrase"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            rows={3}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="mt-2 w-full rounded-card bg-surface px-4 py-3 font-mono text-sm text-ink ring-1 ring-hairline focus:outline-none focus:ring-2 focus:ring-clay"
          />
          <button disabled={busy || phrase.trim() === ""} onClick={() => void withPhrase()} className={`mt-4 ${primary}`}>
            {T.CONNECT}
          </button>
          {!saved && checked.current!.ownerKeyAccounts === null && (
            <button disabled={busy} onClick={startNew} className={`mt-2 ${quiet}`}>
              {T.NO_VAULT_YET}
            </button>
          )}
          {saved?.usable && (
            <button disabled={busy} onClick={() => go("passkey")} className={`mt-2 ${quiet}`}>
              {T.CONNECT_WITH_PASSKEY}
            </button>
          )}
        </div>
      )}

      {(view.step === "new-show" || view.step === "new-check") && (
        <div className="mt-8">
          {view.step === "new-show" ? (
            <ShowPhrase heading="h2" words={phrase.split(" ")} onDone={checkNew} />
          ) : (
            <ConfirmPhrase
              heading="h2"
              words={phrase.split(" ")}
              positions={positions}
              busy={busy}
              onContinue={() => void createVault()}
              onBack={() => setView({ step: "new-show" })}
            />
          )}
          {saveFailed && view.step === "new-check" && (
            <button disabled={busy} onClick={() => void guarded(() => sendNew(true))} className={`mt-2 ${quiet}`}>
              {T.CONNECT_WITHOUT_SAVING}
            </button>
          )}
          <button disabled={busy} onClick={() => go("phrase")} className={`mt-2 ${quiet}`}>
            {T.HAVE_PHRASE}
          </button>
        </div>
      )}

      {view.step === "new-ready" && (
        <div className="mt-8">
          {view.notSaved && <p className="mb-3 text-sm text-ink">{T.NOT_SAVED}</p>}
          <button disabled={busy} onClick={() => void guarded(() => sendNew(view.notSaved))} className={primary}>
            {T.CONNECT}
          </button>
        </div>
      )}

      {view.step === "consent" && (
        <div className="mt-8">
          {view.upgrade && <p className="mb-3 text-ink">{T.UPGRADE_CONSENT}</p>}
          <p className="text-ink">{view.upgrade ? `${T.UPGRADE_STAYS} ${T.KEY_CONSENT}` : T.KEY_CONSENT}</p>
          <button disabled={busy} onClick={() => void again(view.back, view.upgrade ? "upgrade" : "key")} className={`mt-4 ${primary}`}>
            {T.CONNECT}
          </button>
        </div>
      )}

      {view.step === "retry" && (
        <div className="mt-8">
          <p role="alert" className="text-ink">
            {view.sentence}
          </p>
          <button disabled={busy} onClick={() => void again(view.back)} className={`mt-4 ${primary}`}>
            {T.TRY_AGAIN}
          </button>
        </div>
      )}

      {view.step === "invitation" && (
        <div className="mt-8">
          <p className="text-ink">{T.INVITATION_NEEDED}</p>
          <label className="mt-4 block text-sm font-semibold text-ink" htmlFor="connect-invitation">
            {T.INVITATION_LABEL}
          </label>
          <input
            id="connect-invitation"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            maxLength={64}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            className="mt-2 w-full rounded-card bg-surface px-4 py-3 font-mono text-sm text-ink ring-1 ring-hairline focus:outline-none focus:ring-2 focus:ring-clay"
          />
          <button disabled={busy || code.trim() === ""} onClick={() => void withCode(view.back)} className={`mt-4 ${primary}`}>
            {T.CONNECT}
          </button>
        </div>
      )}

      {view.step === "question" && (
        <div className="mt-8">
          {view.sentences.map((s) => (
            <p key={s} className="mb-3 rounded-control bg-surface px-3 py-2 text-sm text-ink ring-1 ring-hairline">
              {s}
            </p>
          ))}
          <button disabled={busy} onClick={() => void connectAnyway()} className={primary}>
            {T.CONNECT_ANYWAY}
          </button>
          <button disabled={busy} onClick={changePhrase} className={`mt-2 ${quiet}`}>
            {T.CHANGE_PHRASE}
          </button>
        </div>
      )}
    </Shell>
  );
}
