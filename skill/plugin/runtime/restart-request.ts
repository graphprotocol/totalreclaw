/**
 * Ask the gateway to restart itself. OpenClaw 2026.6 listens for SIGUSR1 and
 * 2026.12 for SIGUSR2.
 *
 * A signal is sent only from the gateway and only when it has a listener.
 * Outside the gateway a listener may be some library's, with another effect.
 * OpenClaw starts plugin services in the gateway only, so the plugin's
 * service `start()` calls `markGateway()`, after the gateway has registered
 * its own listeners. Returns false when nothing was sent.
 */
type Host = Pick<NodeJS.Process, 'listenerCount' | 'kill' | 'pid'>;

let inGateway = false;
let wanted = false;

export function requestGatewayRestart(host: Host = process): boolean {
  const signal = (['SIGUSR1', 'SIGUSR2'] as const).find((name) => host.listenerCount(name) > 0);
  if (!inGateway || !signal) return false;
  host.kill(host.pid, signal);
  return true;
}

/** Restart once this process is known to be the gateway. */
export function restartWhenGateway(): void {
  wanted = true;
}

/** For the service `start()`. Returns false when a wanted restart was not possible. */
export function markGateway(host: Host = process): boolean {
  inGateway = true;
  if (!wanted) return true;
  wanted = false;
  return requestGatewayRestart(host);
}
