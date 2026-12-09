/**
 * Tests for import-gate.ts — import plan gate (#911). Every implementation
 * must match `tests/parity/fixtures/import-gate-v1.json`.
 *
 * Run with: npx tsx import/import-gate.test.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  importTierGate,
  importTierGateLocal,
  importGateBlockedMessage,
  __testing,
} from './import-gate.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.log(`not ok ${n} - ${name}`);
    failed++;
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(here, '..', '..', '..', 'tests', 'parity', 'fixtures', 'import-gate-v1.json'), 'utf8'),
) as { version: number; cases: Array<{ name: string; managed: boolean; tier: string | null; expected: string }> };

assert(fixture.version === 1 && fixture.cases.length >= 5, 'fixture loads');

// Local rules match the fixture.
for (const c of fixture.cases) {
  const got = importTierGateLocal(c.managed, c.tier);
  assert(JSON.stringify(got) === c.expected, `local: ${c.name}`);
}

// Adapter with no core gate available uses the local rules.
__testing.resetCoreGate(null);
for (const c of fixture.cases) {
  assert(JSON.stringify(importTierGate(c.managed, c.tier)) === c.expected, `fallback: ${c.name}`);
}

// Adapter prefers the core binding when present (byte-for-byte JSON).
let coreCalls = 0;
__testing.resetCoreGate((managed, tier) => {
  coreCalls++;
  return JSON.stringify(importTierGateLocal(managed, tier ?? null));
});
for (const c of fixture.cases) {
  assert(JSON.stringify(importTierGate(c.managed, c.tier)) === c.expected, `core path: ${c.name}`);
}
assert(coreCalls === fixture.cases.length, 'core binding is used when present');

// Whatever @totalreclaw/core is installed must also agree with the fixture.
__testing.resetCoreGate(undefined);
for (const c of fixture.cases) {
  assert(JSON.stringify(importTierGate(c.managed, c.tier)) === c.expected, `installed core or fallback: ${c.name}`);
}

// Messages: no price, point at the CLI upgrade command, distinct unknown text.
const proOnly = importGateBlockedMessage({ allowed: false, reason: 'import_is_pro_only', tier: 'free' });
const unknown = importGateBlockedMessage({ allowed: false, reason: 'tier_unknown' });
assert(!proOnly.includes('$') && proOnly.includes('openclaw totalreclaw upgrade'), 'pro-only message: upgrade command, no price');
assert(unknown.includes('Try again') && unknown !== proOnly, 'tier-unknown message is distinct');

console.log(`\n# ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
