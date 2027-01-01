/**
 * L3 — phrase-safety. Settings: the assistants connected to this vault through
 * our server, and Disconnect. Only a build with the connect page has it.
 *
 * One passkey step opens the list; the owner key stays in `withMasterKey`.
 * The list is read again before a question and after an end, so that it says
 * what is there now.
 * The token it gets lives in this component's memory only.
 */
import { useRef, useState } from "react";
import { useCrypto } from "../contexts/CryptoContext";
import { getServerUrl } from "../lib/api";
import { connectProfileFor, enclaveBaseUrl } from "../lib/connect/config";
import {
  ConnectionsError,
  endConnection,
  listConnections,
  openConnections,
  type Connection,
} from "../lib/connect/connections";
import * as T from "../lib/connect/texts";
import type { ConnectProfile } from "../lib/connect/types";
import { shownText } from "../lib/pageError";

const button =
  "rounded-control bg-surface px-4 py-2 text-sm font-semibold text-ink ring-1 ring-hairline hover:ring-clay disabled:opacity-40";

interface Props {
  /** For tests. The page in the app takes the profile of its build. */
  profile?: ConnectProfile | null;
}

const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString();

export default function ConnectionsSection({ profile = connectProfileFor(getServerUrl()) }: Props) {
  const { withMasterKey } = useCrypto();
  const [list, setList] = useState<Connection[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const token = useRef<string | null>(null);

  const host = profile?.enclaveHosts[0];
  if (!host) return null;
  const base = enclaveBaseUrl({ cs: "", host });

  const forget = () => {
    token.current = null;
    setList(null);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      if (!(e instanceof ConnectionsError)) setError(shownText(e));
      else if (e.failure === "unreachable") setError(T.UNREACHABLE);
      else if (e.failure === "failed") setError(T.CONNECTIONS_FAILED);
      else {
        forget();
        setError(T.SHOW_AGAIN);
      }
    } finally {
      setBusy(false);
    }
  };

  const show = () =>
    run(async () => {
      token.current = await openConnections(base, host, withMasterKey);
      setList(await listConnections(base, token.current));
    });

  const disconnect = (connection: Connection) =>
    run(async () => {
      const name = connection.assistant ?? T.UNKNOWN_ASSISTANT;
      const now = await listConnections(base, token.current!);
      setList(now);
      if (now.some((c) => c.id === connection.id)) {
        if (!confirm(T.disconnectQuestion(name, now.length === 1))) return;
        await endConnection(base, token.current!, connection.id);
      }
      setNote(T.disconnected(name));
      setList(now.filter((c) => c.id !== connection.id));
      // Best effort: the end has happened, whatever this read says.
      await listConnections(base, token.current!).then(setList, forget);
    });

  return (
    <section className="mt-6 rounded-card bg-surface p-5 shadow-soft">
      <h2 className="font-display text-lg font-semibold text-ink">{T.CONNECTIONS_TITLE}</h2>
      <div className="mt-3 text-sm text-ink-muted">
        <p>{T.CONNECTIONS_ABOUT}</p>
        <p className="mt-2">{T.REMOVING_IS_NOT_ENOUGH}</p>
        <p className="mt-2">{T.KEYS_CANNOT_CHANGE}</p>
        {error && (
          <p role="alert" className="mt-3 text-clay-deep">
            {error}
          </p>
        )}
        {note && (
          <p role="status" className="mt-3 font-semibold text-ink">
            {note}
          </p>
        )}
        {list === null ? (
          <button disabled={busy} onClick={() => void show()} className={`mt-3 ${button}`}>
            {T.SHOW_CONNECTIONS}
          </button>
        ) : list.length === 0 ? (
          <p className="mt-3 text-ink">{T.NO_CONNECTIONS}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {list.map((c) => (
              <li key={c.id} className="flex items-center justify-between gap-3">
                <span className="text-ink">
                  {T.connectedTo(c.assistant ?? T.UNKNOWN_ASSISTANT)}{" "}
                  <span className="text-ink-muted">
                    since {day(c.connectedAt)}
                    {c.lastUsedAt !== null && `, last used ${day(c.lastUsedAt)}`}
                  </span>
                </span>
                <button disabled={busy} onClick={() => void disconnect(c)} className={button}>
                  {T.DISCONNECT}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
