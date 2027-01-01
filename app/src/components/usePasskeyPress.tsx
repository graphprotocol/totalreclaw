/**
 * L3 — phrase-safety. A browser can refuse a passkey question that comes some
 * seconds after the press that led to it (Safari). `ask` then waits for one
 * more press and asks in that press: what ran before the question stands.
 *
 * The browser says the same for a question that the user closed, so Cancel
 * ends the wait with that refusal. One question waits at a time: a later
 * refusal ends the one before it the same way.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { AskPasskey } from "../lib/auth/passkey";

interface Waiting {
  go: () => void;
  stop: () => void;
}

const ONE_MORE = "The passkey step did not open, or it was closed. Press the button to go on.";

const refused = (e: unknown) => e instanceof DOMException && e.name === "NotAllowedError";

export function usePasskeyPress() {
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const current = useRef<Waiting | null>(null);
  const gone = useRef(false);

  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
      current.current?.stop();
    };
  }, []);

  const ask = useCallback<AskPasskey>(async <R,>(question: () => Promise<R>): Promise<R> => {
    try {
      return await question();
    } catch (refusal) {
      // A page that is gone has no button to press.
      if (!refused(refusal) || gone.current) throw refusal;
      return new Promise<R>((resolve, reject) => {
        const end = () => {
          current.current = null;
          setWaiting(null);
        };
        current.current?.stop();
        current.current = {
          go: () => {
            end();
            question().then(resolve, reject);
          },
          stop: () => {
            end();
            reject(refusal);
          },
        };
        setWaiting(current.current);
      });
    }
  }, []);

  const prompt = waiting && (
    <div className="mt-3">
      <p role="status" className="text-ink">
        {ONE_MORE}
      </p>
      <button
        autoFocus
        onClick={waiting.go}
        className="mt-2 rounded-control bg-clay px-4 py-2 text-sm font-semibold text-white hover:bg-clay-deep"
      >
        Continue with passkey
      </button>
      <button onClick={waiting.stop} className="ml-3 text-sm text-ink-muted underline">
        Cancel
      </button>
    </div>
  );

  return { ask, prompt };
}
