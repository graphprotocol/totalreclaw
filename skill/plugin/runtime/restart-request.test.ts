/** The plugin asks for a restart only when the gateway can handle it. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { markGateway, requestGatewayRestart, restartWhenGateway } from './restart-request.js';

function host(...listening: string[]) {
  const sent: string[] = [];
  return {
    sent,
    pid: 1,
    listenerCount: (name: string | symbol) => (listening.includes(String(name)) ? 1 : 0),
    kill: (_pid: number, signal?: string | number) => (sent.push(String(signal)), true as const),
  };
}

// Outside the gateway nothing is sent, whoever listens.
const outside = host('SIGUSR1', 'SIGUSR2');
assert.equal(requestGatewayRestart(outside), false);
restartWhenGateway();
assert.deepEqual(outside.sent, []);

// The wanted restart goes out once, when the service starts.
const gateway = host('SIGUSR2');
assert.equal(markGateway(gateway), true);
assert.equal(markGateway(gateway), true);
assert.deepEqual(gateway.sent, ['SIGUSR2']);

for (const [listening, sent] of [
  [['SIGUSR1'], ['SIGUSR1']],
  [['SIGUSR2'], ['SIGUSR2']],
  [['SIGUSR1', 'SIGUSR2'], ['SIGUSR1']],
  [[], []],
] as Array<[string[], string[]]>) {
  const fake = host(...listening);
  assert.equal(requestGatewayRestart(fake), sent.length > 0, listening.join());
  assert.deepEqual(fake.sent, sent, listening.join());
}

// A wanted restart without a listener is reported.
restartWhenGateway();
assert.equal(markGateway(host()), false);

// No other place sends a signal to this process.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist') return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}
assert.deepEqual(
  sources(ROOT).filter((path) => /process\.kill\(\s*process\.pid,\s*['"]SIGUSR/.test(readFileSync(path, 'utf8'))),
  [],
);

console.log('ok - restart-request');
