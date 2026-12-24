const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 600_000;

/**
 * One run at a time, shared by every caller. After a failure the same error for
 * a pause that doubles; an error marked `permanent` is not tried again.
 * An error marked `longPause` gets the longest pause at once.
 * A pause left by a `background` run holds back only other background runs.
 */
export function retryingOnce<A extends unknown[], T>(run: (...args: A) => Promise<T>) {
  let running: Promise<T> | null = null;
  let failure: { error: unknown; at: number; pause: number; background: boolean } | null = null;
  const call = (background: boolean, args: A): Promise<T> => {
    /** The last failure also counts for this caller. */
    const counts = () => failure !== null && (background || !failure.background || failure.pause === Infinity);
    if (counts() && Date.now() - failure!.at < failure!.pause) return Promise.reject(failure!.error);
    running ??= run(...args)
      .then(
        (value) => {
          failure = null;
          return value;
        },
        (error: unknown) => {
          const mark = error as { permanent?: boolean; longPause?: boolean } | null;
          const pause = mark?.permanent
            ? Infinity
            : mark?.longPause
            ? LONGEST_PAUSE_MS
            : Math.min(counts() ? failure!.pause * 2 : FIRST_PAUSE_MS, LONGEST_PAUSE_MS);
          failure = { error, at: Date.now(), pause, background };
          throw error;
        },
      )
      .finally(() => { running = null; });
    return running;
  };
  return Object.assign((...args: A) => call(false, args), {
    /** A run that no one waits for. */
    background: (...args: A) => call(true, args),
  });
}
