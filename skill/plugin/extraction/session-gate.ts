/**
 * What `agent_end` and the trajectory poller keep per session so that a slow,
 * failed or skipped extraction drops nothing without saying so (#929). In
 * memory only. Pure: no I/O.
 */

import { createHash } from 'node:crypto';

/** One extraction reads at most this many characters of conversation. */
export const BATCH_CHARS = 12_000;
/** A longer assistant reply is shortened to this; the user's text never is. */
export const REPLY_CHARS = 2_000;
/** Sessions remembered at most; the one unused longest goes first. */
export const MAX_SESSIONS = 200;
/** Failures in a row before a part of a conversation is given up. */
export const MAX_TRIES = 5;

/** What an earlier release read on the first run of a session. */
const FIRST_RUN_MESSAGES = 6;

/**
 * One run at a time per session. A call that arrives while one is running
 * returns false; the latest such call runs once when that one ends well.
 */
export function createSessionGate(): (key: string, run: () => Promise<void>) => Promise<boolean> {
  const running = new Map<string, (() => Promise<void>) | undefined>();
  return async (key, run) => {
    if (running.has(key)) {
      running.set(key, run);
      return false;
    }
    running.set(key, undefined);
    try {
      let next: (() => Promise<void>) | undefined = run;
      while (next) {
        await next();
        next = running.get(key);
        running.set(key, undefined);
      }
      return true;
    } finally {
      running.delete(key);
    }
  };
}

/** Returns true when the session unused longest was dropped to make room. */
function remember<V>(map: Map<string, V>, key: string, value: V): boolean {
  map.delete(key);
  map.set(key, value);
  return map.size > MAX_SESSIONS && map.delete(map.keys().next().value as string);
}

/**
 * The next part of a conversation to extract, oldest first: what fits in
 * `BATCH_CHARS`, with long assistant replies shortened. `read` counts the raw
 * messages it covers, so the rest is read in the next run.
 */
export function readBatch(
  messages: unknown[],
  toText: (message: unknown) => { role: string; content: string } | null,
  log?: (line: string) => void,
): { batch: Array<{ role: string; content: string }>; read: number; chars: number } {
  const batch: Array<{ role: string; content: string }> = [];
  let chars = 0;
  let read = 0;
  let shortened = 0;
  for (const raw of messages) {
    const message = toText(raw);
    if (!message) {
      read++;
      continue;
    }
    const limit = message.role === 'assistant' ? REPLY_CHARS : BATCH_CHARS;
    // Never cut inside an emoji: some model APIs refuse half a character.
    const content = message.content.length > limit
      ? message.content.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
      : message.content;
    if (batch.length > 0 && chars + content.length > BATCH_CHARS) break;
    if (content.length < message.content.length) {
      if (message.role === 'assistant') shortened++;
      else log?.(`a user message is too long: read the first ${limit} of ${message.content.length} characters`);
    }
    batch.push({ role: message.role, content });
    chars += content.length;
    read++;
  }
  if (shortened > 0) log?.(`shortened ${shortened} long assistant replies to ${REPLY_CHARS} characters`);
  return { batch, read, chars };
}

/**
 * Where each session was last extracted: `pending` returns everything since the
 * last `done`. The first run of a process takes the last 6 messages that hold
 * text. When the host's history no longer matches the mark (compaction,
 * reset), it is read from the start; the store-time dedup handles what was
 * already saved.
 */
export function createSessionMarks(isText: (message: unknown) => boolean, log?: (line: string) => void) {
  const marks = new Map<string, { count: number; hash: string }>();
  const at = (messages: unknown[], count: number) => ({
    count,
    hash: count > 0 ? createHash('sha256').update(JSON.stringify(messages[count - 1] ?? null)).digest('base64') : '',
  });
  return {
    pending(key: string, messages: unknown[]): unknown[] {
      let mark = marks.get(key);
      if (!mark) {
        let from = messages.length;
        for (let found = 0; from > 0 && found < FIRST_RUN_MESSAGES; from--) {
          if (isText(messages[from - 1])) found++;
        }
        mark = at(messages, from);
      }
      if (remember(marks, key, mark)) {
        log?.(`more than ${MAX_SESSIONS} sessions: forgot how far the one unused longest was read`);
      }
      const intact = mark.count <= messages.length && at(messages, mark.count).hash === mark.hash;
      if (!intact) log?.('the history changed since it was last read; reading it from the start');
      return messages.slice(intact ? mark.count : 0);
    },
    /** The first `count` messages of the history have been read. */
    done(key: string, messages: unknown[], count: number = messages.length): void {
      remember(marks, key, at(messages, count));
    },
  };
}

/**
 * Failures in a row per session. After failure n the next try comes 2^(n-1)
 * cycles later (1, 2, 4, 8).
 */
export function createFailureCounter() {
  const failures = new Map<string, { tries: number; wait: number }>();
  return {
    /** One cycle is due: false while it is still waiting. */
    ready(key: string): boolean {
      const f = failures.get(key);
      if (!f || f.wait === 0) return true;
      f.wait--;
      return false;
    },
    /** Returns the failures in a row, this one included. */
    failed(key: string): number {
      const tries = (failures.get(key)?.tries ?? 0) + 1;
      remember(failures, key, { tries, wait: 2 ** (tries - 1) - 1 });
      return tries;
    },
    clear(key: string): void {
      failures.delete(key);
    },
  };
}
