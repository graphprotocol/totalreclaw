/**
 * The Smart Account address of an owner (WASM leg).
 *
 * Fixture `fixtures/account-address-v1.json`, whose addresses were read from the
 * factory on the chain. Asserts the WASM core against it.
 *
 * Siblings: rust/totalreclaw-core/tests/account_address_parity.rs (Rust),
 * tests/parity/test_account_address_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx account-address-parity.test.ts
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

const fx = JSON.parse(readFileSync(join(HERE, 'fixtures', 'account-address-v1.json'), 'utf8')) as {
  vectors: Array<{ owner: string; smart_account: string }>;
  invalid_owners: string[];
  error: string;
};
const core = require(join(HERE, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js')) as {
  smartAccountAddress(owner: string): string;
};

assert.ok(fx.vectors.length >= 5);
for (const { owner, smart_account } of fx.vectors) {
  assert.equal(core.smartAccountAddress(owner), smart_account, owner);
  const lower = `0x${owner.slice(2).toLowerCase()}`;
  assert.equal(core.smartAccountAddress(lower), smart_account, lower);
}
for (const owner of fx.invalid_owners) {
  assert.throws(() => core.smartAccountAddress(owner), new RegExp(fx.error), JSON.stringify(owner));
}
console.log(`account-address parity: ${fx.vectors.length} addresses, ${fx.invalid_owners.length} refusals OK`);
