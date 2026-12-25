/**
 * OpenClaw 2026.12 keeps one session over `/new` and `/reset`: `before_reset`
 * gets the whole chat, the ended sessions too. The messages have no ids, only
 * timestamps, so this keeps per session the time of the newest message that a
 * reset has taken up. Kept on disk: the chat is just as whole after a restart.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Sessions remembered at most; the one reset longest ago goes first. */
const MAX_SESSIONS = 200;

const timeOf = (message: unknown): number | undefined => {
  const at = (message as { timestamp?: unknown } | null)?.timestamp;
  return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
};

function load(file: string): Record<string, number> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {}; // none yet, or damaged: the whole chat is taken, as before
  }
}

/**
 * The part of a reset's history that no earlier reset had, and `taken` to call
 * when this one takes it up. A message without a time is always part of it.
 */
export function sinceLastReset(file: string, session: string, history: unknown[]): { messages: unknown[]; taken: () => void } {
  const key = createHash('sha256').update(session).digest('base64');
  const last = load(file)[key];
  const messages = typeof last === 'number' ? history.filter((m) => !((timeOf(m) ?? Infinity) <= last)) : history;
  const taken = (): void => {
    const newest = history.reduce<number>((max, m) => Math.max(max, timeOf(m) ?? 0), 0);
    if (!session || !newest) return;
    const all = load(file);
    delete all[key];
    all[key] = Math.max(newest, last ?? 0);
    const entries = Object.entries(all).slice(-MAX_SESSIONS);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // Not saved: the next reset takes the whole chat again.
    }
  };
  return { messages, taken };
}
