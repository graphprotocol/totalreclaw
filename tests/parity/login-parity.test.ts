/**
 * Owner-signed relay login (totalreclaw-relay#66) — WASM/TS leg.
 *
 * Reads the shared fixture `rust/totalreclaw-core/tests/fixtures/login_vectors.json`
 * (the same file the Rust native test pins) and asserts the WASM binding —
 * through its camelCase-JSON parse and hex marshaling, the layer the Rust test
 * bypasses — reproduces the canonical message, digest and deterministic
 * (RFC-6979) signature byte-for-byte, recovers the owner, and rejects malformed
 * challenges (finding #2 / delimiter-injection class).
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

// 1. Canonical message / digest / deterministic signature match the fixture.
check(wasm.loginMessage(cj) === fx.message, 'loginMessage matches fixture');
check('0x' + wasm.loginDigest(cj) === fx.digest, 'loginDigest matches fixture');
check('0x' + wasm.signLogin(cj, fx.owner_private_key) === fx.signature, 'signLogin matches fixture (RFC-6979)');

// 2. recoverLoginSigner recovers the owner from the fixture signature.
check(
  wasm.recoverLoginSigner(cj, fx.signature).toLowerCase() === fx.owner_address.toLowerCase(),
  'recoverLoginSigner matches owner',
);

// 3. Malformed challenges are rejected at the binding, never silently signed.
function rejects(overrides: Record<string, unknown>, name: string): void {
  const ch = { ...fx.challenge, ...overrides };
  try {
    wasm.signLogin(JSON.stringify(ch), fx.owner_private_key);
    check(false, `${name} (did not throw)`);
  } catch {
    check(true, name);
  }
}
rejects({ domain: 'api-staging.totalreclaw.xyz\nnonce: evil' }, 'rejects control char in domain');
rejects({ nonce: '' }, 'rejects empty nonce');
rejects({ smartAccount: 'garbage' }, 'rejects malformed smartAccount');
rejects({ domain: '' }, 'rejects empty domain');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
