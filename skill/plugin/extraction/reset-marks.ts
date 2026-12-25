/**
 * OpenClaw 2026.12 keeps one session over `/new` and `/reset`: `before_reset`
 * gets the whole chat, the ended sessions too. So this keeps per session which
 * messages a reset has taken up last, and hands on what comes after them. The
 * place is found by the messages themselves, not by their times: a clock that
 * goes back loses nothing. Not found: the whole history, read twice rather
 * than not at all. Kept on disk: the chat is just as whole after a restart.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Sessions remembered at most; the one reset longest ago goes first. */
const MAX_SESSIONS = 200;
/** Messages kept as the mark: the host may drop or change the last one. */
const MARK_MESSAGES = 3;

const hash = (value: string): string => createHash('sha256').update(value).digest('base64');

/** Who said what, and when if the host says so. */
function keyOf(message: unknown): string {
  const m = message as { role?: unknown; content?: unknown; timestamp?: unknown } | null;
  return hash(JSON.stringify([m?.role, m?.timestamp, m?.content]) ?? '');
}

/** `at`: the mark. `retry`: where the history ended when a read first failed after it. */
type Entry = { at: string[]; retry?: string[] };

function load(file: string): Record<string, Entry> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, Entry>) : {};
  } catch {
    return {}; // none yet, or damaged: the whole chat is taken, as before
  }
}

/**
 * The part of a reset's history that no earlier reset had. `taken` when this
 * one takes it up, `failed` when the model could not read it: after the second
 * failure at the same place the mark moves past what failed first, so that a
 * message the provider always refuses holds back no later session.
 */
export function sinceLastReset(file: string, session: string, history: unknown[], warn: (line: string) => void = () => {}): { messages: unknown[]; taken: () => void; failed: () => number } {
  const id = hash(session);
  const keys = history.map(keyOf);
  const end = keys.slice(-MARK_MESSAGES).reverse();
  let from = 0;
  const mark = load(file)[id]?.at;
  const start = JSON.stringify(mark);
  for (const key of Array.isArray(mark) ? mark : []) {
    // The first place: with two alike, more is read, not less.
    const at = keys.indexOf(key);
    if (at >= 0) {
      from = at + 1;
      break;
    }
  }
  let saved = false;
  // Once: a read that goes on in the background must not undo a later reset.
  const save = (next: (old: Entry | undefined) => Entry): void => {
    if (saved || !session || keys.length === 0) return;
    saved = true;
    const all = load(file);
    // A later reset has moved it past this history: theirs stands.
    const now = all[id]?.at;
    if (now?.[0] && JSON.stringify(now) !== start && !keys.includes(now[0])) return;
    const entry = next(all[id]);
    delete all[id];
    all[id] = entry;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_SESSIONS))), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      warn(`the reset mark could not be saved (${(err as NodeJS.ErrnoException).code ?? 'error'}); the next reset reads the chat again`);
    }
  };
  return {
    messages: history.slice(from),
    taken: () => save(() => ({ at: end })),
    /** Returns how many messages are given up: none at the first failure. */
    failed: () => {
      let given = 0;
      save((old) => {
        if (!old?.retry) return { at: old?.at ?? [], retry: end };
        given = Math.max(0, Math.max(...old.retry.map((key) => keys.indexOf(key))) + 1 - from);
        return { at: old.retry };
      });
      return given;
    },
  };
}
