import { useEffect, useState } from "react";
import { signInPause } from "../lib/auth/signIn";

/**
 * The words for a button that waits after a failed sign-in, or null. Counts
 * down by itself, so that nobody takes the wait for a service that is still down.
 */
export function useSignInPause(): string | null {
  const [, setTick] = useState(0);
  const seconds = signInPause();
  useEffect(() => {
    if (!seconds) return;
    const timer = setTimeout(() => setTick((tick) => tick + 1), 1000);
    return () => clearTimeout(timer);
  });
  if (!seconds) return null;
  return `Try again in ${seconds === 1 ? "1 second" : `${seconds} seconds`}`;
}
