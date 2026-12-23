/**
 * Ask the gateway to restart itself. Which signal it listens for depends on
 * the OpenClaw version: SIGUSR1 up to 2026.9.5, SIGUSR2 from 2026.9.6.
 *
 * A signal is sent only from the gateway and only when it has a listener.
 * Outside the gateway a listener may be some library's, with another effect.
 * OpenClaw starts plugin services in the gateway only, so the plugin's
 * service `start()` calls `markGateway()`, after the gateway has registered
 * its own listeners. Returns false when nothing was sent.
 */
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

type Host = Pick<NodeJS.Process, 'listenerCount' | 'kill' | 'pid'>;

export interface Gateway {
  /** `api.runtime.version` */
  version?: string;
  /** `commands.restart: false`: the gateway ignores the signal. */
  restartOff?: boolean;
}

let inGateway = false;
let wanted = false;

function restartSignal(version = ''): 'SIGUSR1' | 'SIGUSR2' | undefined {
  const [year, month, patch] = (/^(\d+)\.(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number);
  if (!year) return undefined;
  const late = year > 2026 || (year === 2026 && (month > 9 || (month === 9 && patch >= 6)));
  return late ? 'SIGUSR2' : 'SIGUSR1';
}

function usableSignal(gateway: Gateway, host: Host) {
  const signal = restartSignal(gateway.version);
  return inGateway && !gateway.restartOff && signal && host.listenerCount(signal) ? signal : undefined;
}

export function requestGatewayRestart(gateway: Gateway, host: Host = process): boolean {
  const signal = usableSignal(gateway, host);
  if (!signal) return false;
  host.kill(host.pid, signal);
  return true;
}

/** Restart once this process is known to be the gateway. */
export function restartWhenGateway(): void {
  wanted = true;
}

const PAUSE_MS = 10 * 60_000;

function restartedLately(stamp: string): boolean {
  try {
    return Math.abs(Date.now() - statSync(stamp).mtimeMs) < PAUSE_MS;
  } catch {
    return false;
  }
}

/**
 * For the service `start()`. Returns false when a wanted restart was not sent.
 * `stamp` is a file that limits the automatic restart to one in 10 minutes, so
 * that a config that loses its patched key at each start cannot cause a loop.
 */
export function markGateway(gateway: Gateway, stamp: string, host: Host = process): boolean {
  inGateway = true;
  if (!wanted) return true;
  wanted = false;
  if (!usableSignal(gateway, host) || restartedLately(stamp)) return false;
  mkdirSync(dirname(stamp), { recursive: true, mode: 0o700 });
  writeFileSync(stamp, '', { mode: 0o600 });
  return requestGatewayRestart(gateway, host);
}
