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

function load(file: string): Record<string, string[]> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string[]>) : {};
  } catch {
    return {}; // none yet, or damaged: the whole chat is taken, as before
  }
}

/**
 * The part of a reset's history that no earlier reset had, and `taken` to call
 * when this one takes it up.
 */
export function sinceLastReset(file: string, session: string, history: unknown[]): { messages: unknown[]; taken: () => void } {
  const id = hash(session);
  const keys = history.map(keyOf);
  let from = 0;
  const mark = load(file)[id];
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
  const taken = (): void => {
    if (saved || !session || keys.length === 0) return;
    saved = true;
    const all = load(file);
    delete all[id];
    all[id] = keys.slice(-MARK_MESSAGES).reverse();
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-MAX_SESSIONS))), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // Not saved: the next reset takes the whole chat again.
    }
  };
  return { messages: history.slice(from), taken };
}
