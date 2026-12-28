/**
 * Owner-signed relay login — WASM/TS leg.
 *
 * Reads the shared fixture `rust/totalreclaw-core/tests/fixtures/login_vectors.json`
 * (the same file the Rust native test pins) and asserts the WASM binding —
 * through its camelCase-JSON parse and hex marshaling, the layer the Rust test
 * bypasses — reproduces the canonical message, digest and deterministic
 * (RFC-6979) signature byte-for-byte, recovers the owner, and refuses a
 * malformed challenge and a relay URL that does not match the challenge.
 *
 * Siblings: rust/totalreclaw-core/src/login.rs `golden_vectors_match` (Rust),
 * tests/parity/test_login_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx login-parity.test.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));
const fx = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'tests', 'fixtures', 'login_vectors.json'),
    'utf8',
  ),
);

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}

const cj = JSON.stringify(fx.challenge);
const relayUrl = `https://${fx.challenge.domain}`;

// 1. Canonical message / digest / deterministic signature match the fixture.
check(wasm.loginMessage(cj) === fx.message, 'loginMessage matches fixture');
check('0x' + wasm.loginDigest(cj) === fx.digest, 'loginDigest matches fixture');
check('0x' + wasm.signLogin(cj, fx.owner_private_key, relayUrl) === fx.signature, 'signLogin matches fixture (RFC-6979)');

// 2. recoverLoginSigner recovers the owner from the fixture signature.
check(
  wasm.recoverLoginSigner(cj, fx.signature).toLowerCase() === fx.owner_address.toLowerCase(),
  'recoverLoginSigner matches owner',
);

// 3. Malformed challenges are rejected at the binding, never silently signed.
function rejects(overrides: Record<string, unknown>, name: string): void {
  const ch = { ...fx.challenge, ...overrides };
  try {
    wasm.signLogin(JSON.stringify(ch), fx.owner_private_key, relayUrl);
    check(false, `${name} (did not throw)`);
  } catch {
    check(true, name);
  }
}
rejects({ domain: 'api-staging.totalreclaw.xyz\nnonce: evil' }, 'rejects control char in domain');
rejects({ nonce: '' }, 'rejects empty nonce');
rejects({ smartAccount: 'garbage' }, 'rejects malformed smartAccount');
rejects({ domain: '' }, 'rejects empty domain');
rejects({ scope: 'all' }, 'rejects a field outside the five');
rejects({ domain: 'api.totalreclaw.xyz' }, 'rejects a domain that is not the configured relay');

// 4. No error text holds the key.
for (const [url, key] of [
  ['https://example.org', fx.owner_private_key],
  [relayUrl, `${fx.owner_private_key}zz`],
]) {
  let message = '';
  try {
    wasm.signLogin(cj, key, url);
  } catch (e) {
    message = String(e);
  }
  check(message !== '' && !message.includes(fx.owner_private_key.slice(2, 10)), `error without key material (${url})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
