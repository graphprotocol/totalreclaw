/**
 * L3 — phrase-safety. The two screens for a new recovery phrase: write it down,
 * then type some of its words back. Used where a vault is created. Neither
 * screen keeps or sends the phrase.
 */
import { useState } from "react";
import { NO_RECOVERY_COPY, PASSKEY_NOT_BACKUP_COPY } from "../lib/recoveryStatusCopy";

export const PHRASE_WORDS = 12;
/** How many of them the user types back, at random positions (Pedro, 2026-12-02). */
export const CHECKED_WORDS = 4;

/** The words in typed or pasted text: case, line breaks and "1." numbering don't matter. */
function splitWords(text: string): string[] {
  return text.toLowerCase().match(/[a-z]+/g) ?? [];
}

const primary =
  "mt-6 w-full rounded-control bg-clay px-5 py-3 font-semibold text-warm-white transition duration-200 ease-keeper hover:bg-clay-deep disabled:cursor-not-allowed disabled:opacity-40";

interface ScreenProps {
  words: string[];
  /** The page's own title is the first heading where there is one. */
  heading?: "h1" | "h2";
}

export function ShowPhrase({ words, heading: Heading = "h1", onDone }: ScreenProps & { onDone: () => void }) {
  return (
    <>
      <Heading className="font-display text-2xl font-semibold text-ink">Write this down</Heading>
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
      <button onClick={onDone} className={primary}>
        I’ve written it down
      </button>
    </>
  );
}

export function ConfirmPhrase({
  words,
  positions,
  heading: Heading = "h1",
  busy = false,
  onContinue,
  onBack,
}: ScreenProps & { positions: number[]; busy?: boolean; onContinue: () => void; onBack: () => void }) {
  const [answers, setAnswers] = useState<Record<number, string>>({}); // by position
  const [checked, setChecked] = useState(false); // a box was left since the last change
  const [severalWords, setSeveralWords] = useState(false);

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

  return (
    <>
      <Heading className="font-display text-2xl font-semibold text-ink">Confirm your recovery phrase</Heading>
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
      <button disabled={busy || !backupOk} onClick={onContinue} className={primary}>
        Continue
      </button>
      <button
        onClick={onBack}
        disabled={busy}
        className="mt-2 w-full rounded-control px-5 py-2 text-sm font-semibold text-ink-muted hover:text-ink"
      >
        Show the phrase again
      </button>
    </>
  );
}
