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
/** A reply that is cut off costs a full reply each time: given up sooner (as Hermes and MCP do). */
export const CUT_OFF_TRIES = 2;

/** What an earlier release read on the first run of a session. */
const FIRST_RUN_MESSAGES = 6;
/** How many read messages make up a session's mark. */
const MARK_MESSAGES = 3;
/** A run that shows no progress for this long no longer holds its session (#1104). Tests shorten it. */
export const RUN_LIMIT = { ms: 15 * 60 * 1000 };
/** Unread turns kept per session, in characters: what a reset reads at most. The oldest go first. */
export const MAX_KEPT_CHARS = 20 * BATCH_CHARS;
/** A compaction or reset hook reads at most this many parts. */
export const MAX_HOOK_PARTS = 5;
/** After a reset the rest is read in the background: this many parts in all. */
export const MAX_RESET_PARTS = 20;

/**
 * What a run holds of its session. `expired()`: the gate gave up on it, so it
 * must not start to store or move the mark any more. `progress()` starts the
 * limit anew. `store()` runs a write that the session's next run waits for when
 * it outlives the limit; `landed` moves the mark then, if the write succeeded.
 */
export interface RunLease {
  expired(): boolean;
  progress(): void;
  store(write: () => Promise<unknown>, landed?: () => void): Promise<void>;
}
type Run = (lease: RunLease) => Promise<void>;
/** A write under way: whether it succeeded, and what then marks its part as read. */
type Write = { ok: Promise<boolean>; landed?: () => void };

/** Settles as `run` does, or rejects after `limitMs` without progress. */
export function withLimit(run: Run, limitMs: number = RUN_LIMIT.ms, keep: (write: Write | null) => void = () => {}): Promise<void> {
  let expired = false;
  return new Promise<void>((done, failed) => {
    const expire = () => {
      expired = true;
      const err = new Error(`extraction run gave no result for ${Math.round(limitMs / 60_000)} minutes`);
      err.name = 'ExtractionRunLimit'; // the logs show the name only
      failed(err);
    };
    let timer: ReturnType<typeof setTimeout>;
    const lease: RunLease = {
      expired: () => expired,
      progress: () => {
        if (expired) return;
        clearTimeout(timer);
        timer = setTimeout(expire, limitMs);
        timer.unref?.();
      },
      store: async (write, landed) => {
        lease.progress();
        const under = write();
        keep({ ok: under.then(() => true, () => false), landed });
        try {
          await under;
        } finally {
          // In time, the run marks its part itself.
          if (!expired) keep(null);
        }
      },
    };
    lease.progress();
    run(lease).then(done, failed).finally(() => clearTimeout(timer));
  });
}

/**
 * One run at a time per session. A call that arrives while one is running
 * returns false; the latest such call runs once when that one ends well. A run
 * that exceeds the limit counts as failed. The run after it first waits for a
 * write that it left under way.
 */
export function createSessionGate(onQueuedError?: (err: unknown) => void, limitMs?: number, onLimit?: (key: string) => void) {
  const running = new Map<string, Run | undefined>();
  const waiters = new Map<string, Array<() => void>>();
  const writes = new Map<string, Write>();
  const limited = (key: string, run: Run) => withLimit(
    async (lease) => {
      const left = writes.get(key);
      if (left) {
        // Within this run's limit: a write that never ends keeps the runs waiting, not stacking.
        const ok = await left.ok;
        if (lease.expired()) return;
        writes.delete(key);
        if (ok) left.landed?.();
        lease.progress();
      }
      await run(lease);
    },
    limitMs ?? RUN_LIMIT.ms,
    (write) => { if (write) writes.set(key, write); else writes.delete(key); },
  ).catch((err) => {
    if ((err as Error).name === 'ExtractionRunLimit') onLimit?.(key);
    throw err;
  });
  const gate = async (key: string, run: Run): Promise<boolean> => {
    if (running.has(key)) {
      running.set(key, run);
      return false;
    }
    running.set(key, undefined);
    try {
      let next: Run | undefined = run;
      while (next) {
        await limited(key, next);
        next = running.get(key);
        running.set(key, undefined);
      }
      return true;
    } finally {
      running.delete(key);
      for (const wake of waiters.get(key) ?? []) wake();
      waiters.delete(key);
    }
  };
  /** Resolves when no run for this session is going. */
  const idle = (key: string): Promise<void> =>
    running.has(key)
      ? new Promise((wake) => { waiters.set(key, [...(waiters.get(key) ?? []), wake]); })
      : Promise.resolve();
  /** Runs `run` as this session's extraction, after the one that is going. */
  const exclusive = async (key: string, run: Run): Promise<void> => {
    while (running.has(key)) await idle(key);
    // Only its own run: what waits behind it neither holds nor fails this caller.
    await new Promise<void>((done, failed) => {
      let own = true;
      gate(key, async (lease) => {
        try {
          await run(lease);
          own = false;
          done();
        } catch (err) {
          failed(err);
          throw err;
        }
      // `own`: also the limit, which never reaches the `catch` above.
      }).catch((err) => { if (own) failed(err); else onQueuedError?.(err); });
    });
  };
  /** The history is not to be marked from a write left under way (group rule). */
  const forget = (key: string): void => {
    const left = writes.get(key);
    if (left) left.landed = undefined;
  };
  return Object.assign(gate, { idle, exclusive, forget });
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
  saidAt: (message: unknown) => unknown = (m) => (m as { timestamp?: unknown } | null)?.timestamp,
): { batch: Array<{ role: string; content: string }>; read: number; chars: number } {
  const batch: Array<{ role: string; content: string }> = [];
  let chars = 0;
  let read = 0;
  let shortened = 0;
  /** What the message after `i` would add, when it is the reply to it. */
  const replyLength = (i: number): number => {
    for (let j = i + 1; j < messages.length; j++) {
      const next = toText(messages[j]);
      if (next) return next.role === 'assistant' ? Math.min(next.content.length, REPLY_CHARS) : 0;
    }
    return 0;
  };
  for (const [i, raw] of messages.entries()) {
    const turn = toText(raw);
    if (!turn) {
      read++;
      continue;
    }
    const limit = turn.role === 'assistant' ? REPLY_CHARS : BATCH_CHARS;
    // Never cut inside an emoji: some model APIs refuse half a character.
    const content = turn.content.length > limit
      ? turn.content.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
      : turn.content;
    // A part does not end between a prompt and its reply.
    const needed = content.length + (turn.role === 'user' ? replyLength(i) : 0);
    if (batch.length > 0 && chars + needed > BATCH_CHARS) break;
    if (content.length < turn.content.length) {
      if (turn.role === 'assistant') shortened++;
      else log?.(`a user message is too long: read the first ${limit} of ${turn.content.length} characters`);
    }
    // Kept for the date line of the extraction call (conversation-date.ts).
    const timestamp = saidAt(raw);
    batch.push({ role: turn.role, content, ...(timestamp === undefined ? {} : { timestamp }) });
    chars += content.length;
    read++;
  }
  if (shortened > 0) log?.(`shortened ${shortened} long assistant replies to ${REPLY_CHARS} characters`);
  return { batch, read, chars };
}

/**
 * Where each session was last extracted: `pending` returns everything since the
 * last `done`. The first run of a process takes the last 6 messages that hold
 * text. The mark is the role and text of the last messages read, not the whole
 * objects: after a reset the host hands them over with extra fields, and after
 * a compaction at another position. When they are not found (reset history),
 * only the newest part is read: from the start would be paid for in every turn
 * and never reach the end.
 */
export function createSessionMarks(toText: (message: unknown) => unknown, log?: (line: string) => void) {
  type Mark = {
    count: number;
    hash: string;
    /** The first message with text: another one means the front was cut or replaced. */
    head: string;
    /** The messages before the newest user message that was read, how many were read from it on, and their replies. */
    prior: string;
    since: number;
    replies: string;
  };
  const marks = new Map<string, Mark>();
  /** The last three messages with text before `end`: one "ok" is not enough to find a place. */
  const tail = (texts: unknown[], end: number) => {
    const last: unknown[] = [];
    for (let i = end - 1; i >= 0 && last.length < MARK_MESSAGES; i--) if (texts[i]) last.push(texts[i]);
    return last.length > 0 ? createHash('sha256').update(JSON.stringify(last)).digest('base64') : '';
  };
  const textsOf = (messages: unknown[]) => messages.map((m) => toText(m) || null);
  const roleOf = (text: unknown) => (text as { role?: string } | null)?.role;
  const repliesIn = (texts: unknown[], from: number, to: number) =>
    JSON.stringify(texts.slice(from, to).filter((t) => t && roleOf(t) !== 'user'));
  const headOf = (texts: unknown[]) => JSON.stringify(texts.find(Boolean) ?? null);
  const markAt = (texts: unknown[], count: number): Mark => {
    let user = count - 1;
    while (user >= 0 && roleOf(texts[user]) !== 'user') user--;
    const from = Math.max(user, 0);
    return { count, hash: tail(texts, count), head: headOf(texts), prior: tail(texts, from), since: count - from, replies: repliesIn(texts, from, count) };
  };
  /** Where the newest messages that fit one part begin, at a user message if there is one. */
  const newestPart = (texts: unknown[]) => {
    let chars = 0;
    let from = texts.length;
    while (from > 0) {
      const content = (texts[from - 1] as { content?: string } | null)?.content ?? '';
      if (chars > 0 && chars + content.length > BATCH_CHARS) break;
      chars += content.length;
      from--;
    }
    while (from > 0 && from < texts.length - 1 && roleOf(texts[from]) !== 'user') from++;
    return from;
  };
  /**
   * How many messages of this history have been read. With the same words said
   * again and again several places look alike: the old position counts only
   * while the front is unchanged, else the earliest place is taken, so that a
   * turn is read twice rather than skipped. `null`: the place is not in it.
   */
  const placeIn = (texts: unknown[], mark: Mark): number | null => {
    const unchanged = headOf(texts) === mark.head;
    if (unchanged && mark.count <= texts.length && tail(texts, mark.count) === mark.hash) return mark.count;
    for (let end = 1; end <= texts.length; end++) {
      if (texts[end - 1] && tail(texts, end) === mark.hash) return end;
    }
    // The newest user message read can look different now (the host changed
    // it): find the place by what came before it and what was answered.
    const found = (at: number) =>
      at >= 0 && at + mark.since <= texts.length && roleOf(texts[at]) === 'user' && tail(texts, at) === mark.prior &&
      repliesIn(texts, at, at + mark.since) === mark.replies;
    if (mark.since > 0) {
      if (unchanged && found(mark.count - mark.since)) return mark.count;
      // With nothing before it, the replies alone place it: two short sessions that
      // end in the same words would look alike. Read again instead.
      for (let at = 0; mark.prior && at < texts.length; at++) if (found(at)) return at + mark.since;
    }
    return null;
  };
  const held = new Map<string, unknown[]>();
  /** Unread turns that a history no longer reaches: a compaction or reset reads them first. */
  const lost = new Map<string, unknown[]>();
  /** When a turn was said, for the group rule: kept turns are only role and text. */
  const times = new WeakMap<object, unknown>();
  /** Turns the group rule refused when they were kept: they only mark places. */
  const refused = new WeakSet<object>();
  const timeOf = (message: unknown) => (message as { timestamp?: unknown } | null)?.timestamp;
  /** Without those refused when they were kept, or refused by `readable` now. */
  const allowed = (turns: unknown[], readable?: (all: unknown[]) => unknown[]): unknown[] => {
    const kept = turns.filter((t) => !refused.has(t as object));
    if (!readable) return kept;
    const probes = kept.map((t) => ({ timestamp: times.get(t as object) }));
    const may = readable(probes);
    return kept.filter((_, i) => may[i] === probes[i]);
  };
  /** The same words said at another time are another turn. */
  const keyOf = (turn: unknown, at: unknown = times.get(turn as object)) => JSON.stringify([turn, at]);
  /** A message of a history as a kept turn; a kept turn as it is. */
  const asKept = (message: unknown): unknown => {
    if (times.has(message as object)) return message;
    const turn = toText(message) || null;
    if (turn) times.set(turn as object, timeOf(message));
    return turn;
  };
  /** Kept turns that a read in the background has taken. */
  const loans = new Set<{ key: string }>();
  /** Drops the oldest until the rest fits `MAX_KEPT_CHARS`. */
  const capped = (turns: unknown[]): unknown[] => {
    let chars = 0;
    let from = turns.length;
    while (from > 0) {
      chars += (turns[from - 1] as { content?: string }).content?.length ?? 0;
      if (chars > MAX_KEPT_CHARS && from < turns.length) break;
      from--;
    }
    if (from === 0) return turns;
    log?.(`too many unread turns to keep: dropped the ${from} oldest`);
    return turns.slice(from);
  };
  /** Of the kept turns, the unread ones that are not in what is read of `texts` from `from` on. */
  const strand = (key: string, texts: unknown[], from: number, mark: Mark): void => {
    const kept = held.get(key);
    const at = kept ? placeIn(kept, mark) : null;
    if (!kept || at === null) return;
    const there = new Set(texts.slice(from).map((t) => JSON.stringify(t)));
    const already = new Set((lost.get(key) ?? []).map((t) => keyOf(t)));
    const gone = allowed(kept.slice(at)).filter((t) => !there.has(JSON.stringify(t)) && !already.has(keyOf(t)));
    if (gone.length === 0) return;
    remember(lost, key, capped([...(lost.get(key) ?? []), ...gone]));
    log?.(`kept ${gone.length} unread messages for the next compaction or reset`);
  };
  const marked = {
    /** When a message was said: a kept turn holds only role and text. */
    saidAt: (message: unknown): unknown => times.get(message as object) ?? timeOf(message),
    pending(key: string, messages: unknown[], whole = false): unknown[] {
      const texts = textsOf(messages);
      let mark = marks.get(key);
      if (!mark) {
        let from = messages.length;
        for (let found = 0; from > 0 && found < FIRST_RUN_MESSAGES; from--) {
          if (texts[from - 1]) found++;
        }
        mark = markAt(texts, from);
      } else if (placeIn(texts, mark) === null) {
        const from = whole ? 0 : newestPart(texts);
        if (!whole) log?.(`the history changed since it was last read; reading only the newest messages (${from} earlier ones left out)`);
        strand(key, texts, from, mark);
        // The place is now where this reading starts, so that it is lost once.
        mark = markAt(texts, from);
      }
      // Without a session id no mark is kept: two sessions would share one.
      if (key && remember(marks, key, mark)) {
        log?.(`more than ${MAX_SESSIONS} sessions: forgot how far the one unused longest was read`);
      }
      return messages.slice(placeIn(texts, mark) ?? newestPart(texts));
    },
    /** The first `count` messages of the history have been read, the ones from `from` in this run. */
    done(key: string, messages: unknown[], count: number = messages.length, from = 0): void {
      const texts = textsOf(messages);
      if (key) remember(marks, key, markAt(texts, count));
      // A run that began before the history was cut has read some of the kept turns.
      const kept = lost.get(key);
      if (kept) {
        // What stands before `from` can be turns that were set aside and never read.
        const read = new Set(texts.slice(from, count).flatMap((t, i) => (t ? [keyOf(t, timeOf(messages[from + i]))] : [])));
        marked.lostRead(key, kept.filter((t) => read.has(keyOf(t))));
      }
    },
    /**
     * Keeps what is unread of this history, with the messages that mark the
     * place before it, for a compaction or reset that brings none (#1056).
     * In memory only, and only the role and text.
     */
    /** `readable`: what of it may be read (group rule). */
    hold(key: string, messages: unknown[], readable: (all: unknown[]) => unknown[] = (all) => all): void {
      const texts = textsOf(messages);
      let from = messages.length - marked.pending(key, messages).length;
      for (let before = 0; from > 0 && before < MARK_MESSAGES; from--) {
        if (texts[from - 1]) before++;
      }
      const may = textsOf(readable(messages));
      texts.forEach((t, i) => {
        if (!t) return;
        times.set(t as object, timeOf(messages[i]));
        if (!may[i]) refused.add(t as object);
      });
      if (key) remember(held, key, texts.slice(from).filter(Boolean));
    },
    /** Forget all kept turns. */
    dropHeld(): void {
      held.clear();
      lost.clear();
      loans.clear();
    },
    /**
     * Unread turns that are no longer in the history, oldest first. Those that
     * `readable` refuses now are dropped.
     */
    lost(key: string, readable?: (all: unknown[]) => unknown[]): unknown[] {
      const turns = lost.get(key) ?? [];
      if (!readable || turns.length === 0) return turns;
      const may = new Set(allowed(turns, readable));
      marked.lostRead(key, turns.filter((t) => !may.has(t)));
      return lost.get(key) ?? [];
    },
    /**
     * Takes these out for a read in the background, so that no other run reads
     * them. Call the result with what was not read, kept turns or messages of
     * the history; it is kept, unless memory was switched off meanwhile.
     */
    lend(key: string, turns: unknown[]): (unread: unknown[]) => void {
      marked.lostRead(key, turns);
      const loan = { key };
      loans.add(loan);
      return (unread) => {
        if (!loans.delete(loan) || !key) return;
        const back = unread.map(asKept).filter(Boolean);
        if (back.length > 0) remember(lost, key, capped([...back, ...(lost.get(key) ?? [])]));
      };
    },
    /** These of them have been read. */
    lostRead(key: string, read: unknown[]): void {
      const left = (lost.get(key) ?? []).filter((t) => !read.includes(t));
      if (left.length > 0) lost.set(key, left);
      else lost.delete(key);
    },
    /** This session's are not to be read: memory is off here. */
    dropLost(key: string): void {
      lost.delete(key);
      for (const loan of loans) if (loan.key === key) loans.delete(loan);
    },
    /** What `hold` kept; with `drop` it is forgotten (a reset ends the conversation). */
    held(key: string, drop = false, readable?: (all: unknown[]) => unknown[]): unknown[] {
      const messages = allowed(held.get(key) ?? [], readable);
      if (drop) held.delete(key);
      return messages;
    },
  };
  return marked;
}

/**
 * Failures in a row per session. After failure n the next try comes 2^(n-1)
 * cycles later (1, 2, 4, 8).
 */
export function createFailureCounter() {
  // `at` is unset for a skipped session while the service is away.
  const failures = new Map<string, { tries: number; wait: number; at?: number; skipped?: boolean }>();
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
      remember(failures, key, { tries, wait: 2 ** (tries - 1) - 1, at: Date.now() });
      return tries;
    },
    clear(key: string): void {
      failures.delete(key);
    },
    /**
     * Its turns were left unread because the service is away. It is no failed
     * try, but `any()` says so until this session is read: another session that
     * stores must not let the readers pass these turns.
     */
    skipped(key: string): void {
      const f = failures.get(key);
      remember(failures, key, { tries: f?.tries ?? 0, wait: f?.wait ?? 0, skipped: true });
    },
    /**
     * Some session's last cycle failed within the hour, or was skipped: then
     * the hour counts from the first call that finds the service back (`away`
     * false). One that never comes back says nothing after that.
     */
    any(away = false): boolean {
      const now = Date.now();
      let found = false;
      for (const f of failures.values()) {
        if (f.skipped) f.at = away ? undefined : f.at ?? now;
        if (f.at === undefined || now - f.at < 60 * 60 * 1000) found = true;
      }
      return found;
    },
  };
}
