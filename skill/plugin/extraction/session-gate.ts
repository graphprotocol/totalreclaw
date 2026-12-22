/**
 * One run at a time per session (#929): a second `agent_end` for a session
 * whose extraction is still running does nothing.
 */
export function createSessionGate(): (key: string, run: () => Promise<void>) => Promise<boolean> {
  const running = new Set<string>();
  return async (key, run) => {
    if (running.has(key)) return false;
    running.add(key);
    try {
      await run();
      return true;
    } finally {
      running.delete(key);
    }
  };
}

/** What an earlier release read on the first run of a session. */
const FIRST_RUN_MESSAGES = 6;

/**
 * Where each session was last extracted, so a skipped or failed run loses
 * nothing (#929): `pending` returns everything since the last `done`. The
 * first run of a process takes the last 6 messages that hold text. When the
 * host's history no longer matches the mark (compaction, reset), it is read in
 * full; the store-time dedup handles what was already saved.
 */
export function createSessionMarks(isText: (message: unknown) => boolean) {
  const marks = new Map<string, { count: number; last: string }>();
  const at = (messages: unknown[], count: number) => ({
    count,
    last: count > 0 ? JSON.stringify(messages[count - 1] ?? null) : '',
  });
  return {
    pending(key: string, messages: unknown[]): unknown[] {
      let mark = marks.get(key);
      if (!mark) {
        let from = messages.length;
        for (let found = 0; from > 0 && found < FIRST_RUN_MESSAGES; from--) {
          if (isText(messages[from - 1])) found++;
        }
        marks.set(key, (mark = at(messages, from)));
      }
      const intact = mark.count <= messages.length && at(messages, mark.count).last === mark.last;
      return messages.slice(intact ? mark.count : 0);
    },
    done(key: string, messages: unknown[]): void {
      marks.set(key, at(messages, messages.length));
    },
  };
}
