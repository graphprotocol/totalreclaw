/**
 * Fact ids on DataEdge V1 and V2 (WASM leg).
 *
 * Fixture `fixtures/fact-ids-v1.json`. Asserts the WASM core against it, and
 * ties both to the subgraph: the source of `compositeId` is taken out of
 * `subgraph/src/mapping.ts`, its type annotations are stripped, and it is
 * executed for every case. The function uses only `startsWith` and `+`, which
 * mean the same in AssemblyScript and JavaScript.
 *
 * Siblings: rust/totalreclaw-core/tests/fact_ids_parity.rs (Rust),
 * tests/parity/test_fact_ids_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx fact-ids-parity.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const require = createRequire(import.meta.url);

type Expected<T> = T | { error: string };
interface Case {
  name: string;
  owner: string;
  id: string;
  mapping_key: string;
  subgraph_id: Expected<string>;
  payload_id: Expected<string>;
  lookup_ids: Expected<string[]>;
  diverges?: string;
}
const fx = JSON.parse(readFileSync(join(HERE, 'fixtures', 'fact-ids-v1.json'), 'utf8')) as {
  cases: Case[];
  invalid_owners: string[];
  lookup_owner: string;
  lookup_id: string;
  lookup_responses: Array<{ name: string; response: unknown; state?: string; error?: string }>;
};

const core = require(join(ROOT, 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js')) as {
  toSubgraphId(owner: string, id: string): string;
  toPayloadId(owner: string, id: string): string;
  lookupIds(owner: string, id: string): string[];
  confirmLookupQuery(): string;
  confirmLookupParse(owner: string, id: string, responseJson: string): string;
};

const isError = (v: unknown): v is { error: string } =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && 'error' in v;

let checks = 0;
function check<T>(name: string, fn: () => T, want: Expected<T>): void {
  checks++;
  if (isError(want)) {
    assert.throws(fn, (e: unknown) => e instanceof Error && e.message.includes(want.error), name);
  } else {
    assert.deepEqual(fn(), want, name);
  }
}

// --- the real mapping -------------------------------------------------------
const mapping = readFileSync(join(ROOT, 'subgraph', 'src', 'mapping.ts'), 'utf8');
const src = mapping.match(/^function compositeId\([\s\S]*?^\}/m)?.[0];
assert.ok(src, 'compositeId not found in subgraph/src/mapping.ts');
const compositeId = new Function(`${src.replace(/: string/g, '')}\nreturn compositeId;`)() as (
  senderHex: string,
  payloadId: string,
) => string;

for (const c of fx.cases) {
  const sender = c.owner.toLowerCase(); // Address.toHexString() is lowercase
  check(`mapping: ${c.name}`, () => compositeId(sender, c.id), c.mapping_key);
  // The core result is the mapping's key, unless the fixture says why not.
  assert.equal(c.subgraph_id === c.mapping_key, c.diverges === undefined, c.name);
  if (!isError(c.subgraph_id)) {
    // What the client writes lands where the client looks.
    const key = compositeId(sender, core.toPayloadId(c.owner, c.id));
    check(`write lands on the lookup key: ${c.name}`, () => key, c.subgraph_id);
    assert.ok(core.lookupIds(c.owner, c.id).includes(key), c.name);
  }
}

// --- core -------------------------------------------------------------------
for (const c of fx.cases) {
  check(`toSubgraphId: ${c.name}`, () => core.toSubgraphId(c.owner, c.id), c.subgraph_id);
  check(`toPayloadId: ${c.name}`, () => core.toPayloadId(c.owner, c.id), c.payload_id);
  check(`lookupIds: ${c.name}`, () => core.lookupIds(c.owner, c.id), c.lookup_ids);
}
for (const o of fx.invalid_owners) {
  const want = { error: 'owner is not an address' };
  check(`toSubgraphId owner ${o}`, () => core.toSubgraphId(o, 'f1'), want);
  check(`toPayloadId owner ${o}`, () => core.toPayloadId(o, 'f1'), want);
  check(`lookupIds owner ${o}`, () => core.lookupIds(o, 'f1'), want);
  check(`confirmLookupParse owner ${o}`, () => core.confirmLookupParse(o, 'f1', '{"facts":[]}'), want);
}
for (const r of fx.lookup_responses) {
  for (const id of [fx.lookup_id, core.toSubgraphId(fx.lookup_owner, fx.lookup_id)]) {
    check(
      `confirmLookupParse: ${r.name}`,
      () => core.confirmLookupParse(fx.lookup_owner, id, JSON.stringify(r.response)),
      r.state ?? { error: r.error! },
    );
  }
}
assert.ok(core.confirmLookupQuery().includes('id_in: $ids, owner: $owner }'));

console.log(`fact-ids parity: ${checks} checks passed`);
