const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 600_000;

/**
 * One run at a time, shared by every caller. After a failure the same error for
 * a pause that doubles; an error marked `permanent` is not tried again.
 */
export function retryingOnce<A extends unknown[], T>(run: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  let running: Promise<T> | null = null;
  let failure: { error: unknown; at: number; pause: number } | null = null;
  return (...args) => {
    if (failure && Date.now() - failure.at < failure.pause) return Promise.reject(failure.error);
    running ??= run(...args)
      .then(
        (value) => {
          failure = null;
          return value;
        },
        (error: unknown) => {
          const pause = (error as { permanent?: boolean } | null)?.permanent
            ? Infinity
            : Math.min(failure ? failure.pause * 2 : FIRST_PAUSE_MS, LONGEST_PAUSE_MS);
          failure = { error, at: Date.now(), pause };
          throw error;
        },
      )
      .finally(() => { running = null; });
    return running;
  };
}
