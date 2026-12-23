/** The plugin asks for a restart only when the gateway can handle it. */
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

const tmp = mkdtempSync(join(tmpdir(), 'tr-restart-'));
const stamp = join(tmp, 'state', 'last-auto-restart');
const old = { version: '2026.6.11' };
const late = { version: '2026.12.18' };

// Outside the gateway nothing is sent, whoever listens.
const outside = host('SIGUSR1', 'SIGUSR2');
assert.equal(requestGatewayRestart(late, outside), false);
restartWhenGateway();
assert.deepEqual(outside.sent, []);

// The wanted restart goes out once, when the service starts.
const gateway = host('SIGUSR2');
assert.equal(markGateway(late, stamp, gateway), true);
assert.equal(markGateway(late, stamp, gateway), true);
assert.deepEqual(gateway.sent, ['SIGUSR2']);

// One automatic restart in 10 minutes, also across processes (the stamp is on disk).
restartWhenGateway();
assert.equal(markGateway(late, stamp, gateway), false);
assert.deepEqual(gateway.sent, ['SIGUSR2']);
const before = new Date(Date.now() - 11 * 60_000);
utimesSync(stamp, before, before);
restartWhenGateway();
assert.equal(markGateway(late, stamp, gateway), true);
assert.deepEqual(gateway.sent, ['SIGUSR2', 'SIGUSR2']);
// The command is not limited.
assert.equal(requestGatewayRestart(late, gateway), true);

// The version picks the signal, not whoever listens.
for (const [version, sent] of [
  ['2026.6.11', 'SIGUSR1'],
  ['2026.9.5', 'SIGUSR1'],
  ['2026.9.6', 'SIGUSR2'],
  ['2026.12.18', 'SIGUSR2'],
  ['2027.1.1-beta.1', 'SIGUSR2'],
]) {
  const fake = host('SIGUSR1', 'SIGUSR2');
  assert.equal(requestGatewayRestart({ version }, fake), true, version);
  assert.deepEqual(fake.sent, [sent], version);
}

// No listener for that signal, an unknown version, or restarts switched off: nothing.
for (const [gw, fake] of [
  [late, host('SIGUSR1')],
  [old, host('SIGUSR2')],
  [{}, host('SIGUSR1', 'SIGUSR2')],
  [{ ...late, restartOff: true }, host('SIGUSR2')],
] as const) {
  assert.equal(requestGatewayRestart(gw, fake), false);
  assert.deepEqual(fake.sent, []);
}

// A wanted restart that cannot happen is reported.
restartWhenGateway();
assert.equal(markGateway(late, stamp, host()), false);
rmSync(tmp, { recursive: true, force: true });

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
