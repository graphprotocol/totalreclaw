/**
 * OpenClaw 2026.12 does not wait for every hook and closes a finished command's
 * work scope; a model call made from such work is refused
 * (`LLM_RUNTIME_LIFECYCLE`). A context taken by the plugin itself is no way out:
 * a hot reload loads the plugin inside such a scope. The host's own
 * `runInDetachedAsyncContext` runs the call outside all of them.
 *
 * 2026.6.11 and 2026.9.2 do not export it and refuse nothing: called directly.
 */

type Detached = <T>(run: () => T) => T;

export function createDetachedCall(load: () => Promise<unknown>): <T>(run: () => Promise<T>) => Promise<T> {
  // Not awaited at the top level: OpenClaw loads plugins with `require()`.
  const found: Promise<Detached | undefined> = load().then(
    (sdk) => (sdk as { runInDetachedAsyncContext?: Detached } | undefined)?.runInDetachedAsyncContext,
    () => undefined,
  );
  return async (run) => {
    const detached = await found;
    return detached ? detached(run) : run();
  };
}

export const outsideHostWork = createDetachedCall(() => import('openclaw/plugin-sdk/concurrency-runtime' as string));
