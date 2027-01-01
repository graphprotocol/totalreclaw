/**
 * L3 — phrase-safety. Settings: the assistants connected to this vault through
 * our server, and Disconnect. Only a build with the connect page has it.
 *
 * One passkey step opens the list; the owner key stays in `withMasterKey`.
 * The list is read again before a question and after an end, so that it says
 * what is there now.
 * The token it gets lives in this component's memory only.
 *
 * The server's proof is checked first, as on the connect page. Until it passes,
 * nothing is signed for the server and nothing more is sent to it.
 *
 * In a build with server keys the account on the chain says which keys work,
 * and Disconnect turns the key off there first. That needs no server: after
 * any failure of the server's part the keys of the chain are still listed.
 *
 * A passkey question that the browser refuses is asked again in a press
 * (usePasskeyPress); the proof and what was prepared stand meanwhile.
 */
import { useRef, useState } from "react";
import { useCrypto } from "../contexts/CryptoContext";
import { getServerUrl } from "../lib/api";
import { runSettingsCheck } from "../lib/connect/check";
import { connectProfileFor } from "../lib/connect/config";
import {
  assistantRows,
  ConnectionsError,
  endConnection,
  listConnections,
  openConnections,
  TOKEN_LIFE_MS,
  type AssistantRow,
  type Connection,
  type SessionKeyEntry,
  type WithOwnerKey,
} from "../lib/connect/connections";
import * as T from "../lib/connect/texts";
import type { ConnectProfile, VerifiedServer } from "../lib/connect/types";
import { PageError, shownText } from "../lib/pageError";
import { usePasskeyPress } from "./usePasskeyPress";

const button =
  "rounded-control bg-surface px-4 py-2 text-sm font-semibold text-ink ring-1 ring-hairline hover:ring-clay disabled:opacity-40";

interface Props {
  /** For tests. The page in the app takes the profile of its build. */
  profile?: ConnectProfile | null;
}

const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString();

const nameOf = (row: AssistantRow) =>
  row.assistant ?? (row.id === null && row.key ? T.serverKey(row.key) : T.UNKNOWN_ASSISTANT);

const sameRow = (a: AssistantRow, b: AssistantRow) => (a.id !== null ? a.id === b.id : a.key === b.key);

/** The list as it is now. `server` is null while it cannot be asked. */
interface Listing {
  rows: AssistantRow[];
  server: Connection[] | null;
  /** Why it cannot, as the page says it. */
  why?: string;
  /** Its token ran out: the button gets a new one. */
  ranOut?: boolean;
}

/** What the page says about a server that it could not ask. */
function whyNot(error: unknown, ranOut: boolean): string {
  if (ranOut) return `${T.SHOW_AGAIN} ${T.CAN_STILL_STOP}`;
  if (!(error instanceof ConnectionsError)) return `${shownText(error)} ${T.CAN_STILL_STOP}`;
  return error.failure === "unchecked" ? T.SERVER_NOT_CHECKED : T.SERVER_NOT_REACHED;
}

export default function ConnectionsSection({ profile = connectProfileFor(getServerUrl()) }: Props) {
  const { keys, withMasterKey } = useCrypto();
  const [list, setList] = useState<Listing | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const token = useRef<string | null>(null);
  /** When the token was got, by this device's clock. */
  const tokenSince = useRef(0);
  /** The server once its proof passed. */
  const proven = useRef<VerifiedServer | null>(null);
  /** A key was seen on the chain: "no key list" is then not an answer. */
  const seenKey = useRef(false);
  const { ask, prompt } = usePasskeyPress();

  const host = profile?.enclaveHosts[0];
  if (!host) return null;
  const withServerKeys = profile.accountImplementation !== null;
  const withOwnerKey: WithOwnerKey = (fn) => ask(() => withMasterKey(fn));

  const forget = () => {
    token.current = null;
    proven.current = null;
    setList(null);
  };

  const checkedServer = async (): Promise<VerifiedServer> => {
    if (proven.current) return proven.current;
    const result = await runSettingsCheck(host, profile);
    if (!result.ok) {
      console.warn(`server proof: ${result.error.code}`, result.error.detail ?? "");
      throw new ConnectionsError(result.error.code === "attestation-unreachable" ? "unreachable" : "unchecked");
    }
    return (proven.current = result.value);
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
      else if (e.failure === "unchecked") setError(T.CHECK_FAILED);
      else {
        forget();
        // "Press again" must not be all that is left of the keys on the chain.
        const chain = withServerKeys ? await read(false).catch(() => null) : null;
        if (chain?.rows.length) setList({ ...chain, why: whyNot(e, true) });
        else setError(T.SHOW_AGAIN);
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * Server first: its passkey step comes right after the click. `askServer` is
   * false after it could not be reached: only the button asks it again, and
   * `last` is then what the page said about it.
   */
  const read = async (askServer = true, last = list?.why): Promise<Listing> => {
    let server: Connection[] | null = null;
    let down: { error: unknown; ranOut: boolean } | null = null;
    if (askServer) {
      try {
        const checked = await checkedServer();
        if (token.current === null) {
          token.current = await openConnections(checked, withOwnerKey);
          tokenSince.current = Date.now();
        }
        server = await listConnections(checked, token.current);
      } catch (e) {
        // Whatever failed, the chain is still listed, where there is one.
        if (!withServerKeys) throw e;
        const expired = e instanceof ConnectionsError && e.failure === "expired";
        // Only a token that is old by this device's clock is got again. A server
        // that refuses one still in its time counts as failed.
        const ranOut = expired && token.current !== null && Date.now() - tokenSince.current >= TOKEN_LIFE_MS;
        down = { error: expired && !ranOut ? new ConnectionsError("failed") : e, ranOut };
        token.current = null;
        // A passkey step that did not happen says nothing about the proof.
        if (e instanceof ConnectionsError) proven.current = null;
      }
    }
    let chain: SessionKeyEntry[] = [];
    if (withServerKeys) {
      const onChain = await (await import("../lib/connect/serverKeys")).readServerKeys(keys!);
      // A node that is behind also answers "no key list". With a key seen or
      // named, that says nothing, and nothing may be claimed from it.
      if (onChain === null && (seenKey.current || server?.some((c) => c.key))) {
        throw new PageError(T.ACCOUNT_NOT_READ);
      }
      chain = onChain ?? [];
      if (chain.length > 0) seenKey.current = true;
    }
    const rows = assistantRows(chain, server);
    // Nothing on the chain does not mean that nothing is connected.
    if (down && rows.length === 0) throw down.error;
    if (!askServer) return { rows, server, why: last };
    return { rows, server, why: down ? whyNot(down.error, down.ranOut) : undefined, ranOut: down?.ranOut };
  };

  const show = () =>
    run(async () => {
      token.current = null;
      setList(await read());
    });

  const disconnect = (row: AssistantRow) =>
    run(async () => {
      const askServer = list!.server !== null;
      const now = await read(askServer);
      setList(now);
      // Its token ran out: the page says so, and asks nothing yet.
      if (now.ranOut) return;
      // The server can stop naming a key. The key that was asked about is then
      // still the one to turn off.
      const listed = row.key ? now.rows.find((r) => r.key === row.key) : undefined;
      const current = now.rows.find((r) => sameRow(r, row)) ?? listed;
      if (!current) {
        // Without the server, only a key that the chain no longer lists is off.
        const unreached = row.key ? T.savingStopped : T.nothingChanged;
        setNote(now.server === null ? unreached(nameOf(row)) : T.disconnected(nameOf(row)));
        return;
      }
      const name = nameOf(current);
      const id = now.server === null ? null : current.id;
      const key = current.key ?? listed?.key ?? null;
      const question =
        id !== null
          ? T.disconnectQuestion(name, now.server!.length === 1)
          : now.server === null
            ? T.revokeQuestion(name)
            : T.unnamedKeyQuestion(name);
      if (!confirm(question)) return;
      if (key) {
        const { revokeServerKey } = await import("../lib/connect/serverKeys");
        await revokeServerKey(keys!, withOwnerKey, key, profile.chainId);
      }
      // Without the server, only the key is off.
      let ended = now.server !== null;
      if (id !== null) {
        try {
          await endConnection(await checkedServer(), token.current!, id);
        } catch (e) {
          // The key is off; say that, and what is not known.
          if (!key) throw e;
          ended = false;
        }
      }
      setNote(!ended ? T.savingStopped(name) : id === null ? T.keyOff(name) : T.disconnected(name));
      // A row without a connection at the server ends with its key.
      const left = ended || current.id === null ? [] : [{ ...current, key: null, validUntil: null }];
      const rows = now.rows.flatMap((r) => (sameRow(r, current) ? left : key && r.key === key ? [] : [r]));
      setList({ ...now, rows });
      // Best effort: the end has happened, whatever this read says.
      await read(now.server !== null, now.why).then(setList, forget);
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
        {prompt}
        {note && (
          <p role="status" className="mt-3 font-semibold text-ink">
            {note}
          </p>
        )}
        {list !== null && list.server === null && (
          <p className="mt-3 text-clay-deep">{list.why ?? T.SERVER_NOT_REACHED}</p>
        )}
        {list !== null && list.server !== null && list.rows.some((r) => r.id === null) && (
          <p className="mt-3 text-clay-deep">{T.UNNAMED_KEY}</p>
        )}
        {(list === null || list.server === null) && (
          <button disabled={busy} onClick={() => void show()} className={`mt-3 ${button}`}>
            {T.SHOW_CONNECTIONS}
          </button>
        )}
        {list === null ? null : list.rows.length === 0 ? (
          // Nothing on the chain does not mean that nothing is connected.
          list.server !== null && <p className="mt-3 text-ink">{T.NO_CONNECTIONS}</p>
        ) : (
          <ul className="mt-3 space-y-2">
            {list.rows.map((row) => (
              <li key={row.id ?? row.key} className="flex items-center justify-between gap-3">
                <span className="text-ink">
                  {row.id === null ? nameOf(row) : T.connectedTo(nameOf(row))}{" "}
                  <span className="text-ink-muted">
                    {[
                      row.connectedAt === null ? null : `since ${day(row.connectedAt)}`,
                      row.lastUsedAt === null ? null : `last used ${day(row.lastUsedAt)}`,
                      row.validUntil === null ? null : T.savesUntil(day(row.validUntil)),
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </span>
                <button disabled={busy} onClick={() => void disconnect(row)} className={button}>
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
