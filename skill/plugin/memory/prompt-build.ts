/**
 * Helpers for the `before_prompt_build` hook (#1016).
 *
 * The hook can fire more than once for one run (a retry, or a prompt that is
 * rebuilt). The block is built once per run and returned again, so recall runs
 * once, one-time notices are used once, and the retried prompt still has them.
 * This needs a run id (`ctx.runId`, typed optional in 2026.6.11) or a message
 * id (newer versions). Without either, every firing builds again.
 * A build with no block, or whose search failed, is not kept, so a retry tries
 * again. A kept block lives five minutes at most. Some OpenClaw
 * paths (paired nodes, cron) use the session id as the run id; that id does not
 * tell two turns apart, so nothing is kept for it.
 */

export interface PromptBuildEvent {
  prompt?: string;
  currentUserMessage?: string;
  currentUserMessageId?: string;
  messages?: unknown[];
}

const KEEP_MS = 5 * 60_000;

/** No answer from the assistant yet. */
export function isFirstTurn(event: PromptBuildEvent | undefined): boolean {
  return !(event?.messages ?? []).some((m) => (m as { role?: string } | null)?.role === 'assistant');
}

/** The digest goes in front of the recall results, or stands alone. */
export function withDigest(
  found: { prependContext: string } | undefined,
  digest: string,
): { prependContext: string } | undefined {
  if (!digest) return found;
  return { prependContext: found ? `${digest}\n\n${found.prependContext}` : digest };
}

/**
 * The text to recall for. Newer OpenClaw versions give the user's request on
 * its own; `prompt` may also hold history. An empty `currentUserMessage` means
 * there is no text request, so it does not fall back to `prompt`.
 */
export function recallQuery(event: PromptBuildEvent | undefined): string {
  return event?.currentUserMessage ?? event?.prompt ?? '';
}

/** OpenClaw 2026.12 drops the hook's result after this long. */
export const HOOK_BUDGET_MS = 15_000;

/** Automatic recall stops waiting for reads here, so that its answer still reaches the model. */
export const RECALL_DEADLINE_MS = HOOK_BUDGET_MS - 2_000;

/** Of that time, this much stays for the reads when the embedding model is slow to load. */
export const RECALL_READ_RESERVE_MS = 6_000;

/** `read`, or `late()` thrown when it has no answer at `end`. The read itself goes on. */
export async function beforeDeadline<T>(read: Promise<T>, end: number, late: () => Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(late()), Math.max(0, end - Date.now())); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One-time notices are used up only when a block reaches the model. `build`
 * passes `keep` a function that puts the notices back; it runs when the build
 * gives no block, fails, or is too late for the host.
 */
export async function keepNoticesUnlessDelivered<T>(
  build: (keep: (restore: () => void) => void) => Promise<T | undefined>,
  now: () => number = Date.now,
): Promise<T | undefined> {
  const started = now();
  let restore = () => {};
  let block: T | undefined;
  try {
    block = await build((r) => (restore = r));
    return block;
  } finally {
    if (block === undefined || now() - started >= HOOK_BUDGET_MS - 500) restore();
  }
}

export function createOncePerRun<T>(maxRuns = 32, now: () => number = Date.now) {
  const runs = new Map<string, { built: Promise<T>; at: number }>();
  return (event: unknown, ctx: unknown, build: (dontKeep: () => void) => Promise<T>): Promise<T> => {
    const c = ctx as { runId?: string; sessionKey?: string; sessionId?: string } | undefined;
    const id = (event as PromptBuildEvent | undefined)?.currentUserMessageId ?? c?.runId;
    if (!id || id === c?.sessionId) return build(() => {});
    const key = JSON.stringify([c?.sessionKey ?? c?.sessionId ?? '', id]);
    const kept = runs.get(key);
    if (kept && now() - kept.at < KEEP_MS) return kept.built;
    let keep = true;
    const built = build(() => (keep = false));
    const entry = { built, at: now() };
    runs.delete(key);
    runs.set(key, entry);
    if (runs.size > maxRuns) runs.delete(runs.keys().next().value as string);
    const drop = () => void (runs.get(key) === entry && runs.delete(key));
    built.then((block) => (!keep || block === undefined) && drop(), drop);
    return built;
  };
}
