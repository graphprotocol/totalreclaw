/** A stand-in for the sign-in that sends a fixed key, as a relay without login gets it. */
import type { RelayAuth } from '../../src/relay-login';

export function keyAuth(key: string): RelayAuth {
  return {
    fetch: (input, init = {}) =>
      globalThis.fetch(input, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${key}` },
      }),
  };
}
