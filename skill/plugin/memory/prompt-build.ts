/**
 * Helpers for the `before_prompt_build` hook (#1016).
 *
 * The hook can fire more than once for one run (a retry, or a prompt that is
 * rebuilt). The block is built once per run and returned again, so recall runs
 * once, one-time notices are used once, and the retried prompt still has them.
 */

export interface PromptBuildEvent {
  prompt?: string;
  currentUserMessage?: string;
  currentUserMessageId?: string;
}

/**
 * The text to recall for. Newer OpenClaw versions give the user's request on
 * its own; `prompt` may also hold history. An empty `currentUserMessage` means
 * there is no text request, so it does not fall back to `prompt`.
 */
export function recallQuery(event: PromptBuildEvent | undefined): string {
  return event?.currentUserMessage ?? event?.prompt ?? '';
}

export function createOncePerRun<T>(maxRuns = 32) {
  const runs = new Map<string, Promise<T>>();
  return (event: unknown, ctx: unknown, build: () => Promise<T>): Promise<T> => {
    const c = ctx as { runId?: string; sessionKey?: string } | undefined;
    const id = (event as PromptBuildEvent | undefined)?.currentUserMessageId ?? c?.runId;
    if (!id) return build();
    const key = JSON.stringify([c?.sessionKey ?? '', id]);
    let built = runs.get(key);
    if (!built) {
      built = build();
      runs.set(key, built);
      if (runs.size > maxRuns) runs.delete(runs.keys().next().value as string);
    }
    return built;
  };
}
