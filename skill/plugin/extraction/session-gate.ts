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
