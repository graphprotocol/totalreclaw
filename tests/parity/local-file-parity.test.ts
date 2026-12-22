/**
 * Sealed local state files (#945) -- WASM/TS leg.
 *
 * Reads `fixtures/local-file-v1.json` (written by the independent
 * stdlib-Python generator `fixtures/generate-local-file-v1.py`) and asserts the
 * WASM core opens every file, refuses the wrong role, owner, key or a changed
 * byte, and seals files it can open again.
 *
 * Siblings: rust/totalreclaw-core/src/local_file.rs (Rust, exact bytes),
 * tests/parity/test_local_file_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx local-file-parity.test.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));
const fx = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'local-file-v1.json'), 'utf8'));

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}
// A refusal is a thrown Error. A trap (a panic inside the module) is not.
function throws(fn: () => unknown): boolean {
  try { fn(); return false; } catch (e) { return e instanceof Error && !(e instanceof WebAssembly.RuntimeError); }
}
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const bytes = (h: string) => new Uint8Array(Buffer.from(h, 'hex'));

const key: string = fx.encryption_key_hex;
const otherKey = '00'.repeat(32);
const roles = Object.keys(fx.subkeys_hex);
const otherOwner = '0x' + 'cd34'.repeat(10);

check(fx.cases.length > 0, 'fixture has cases');
for (const c of fx.cases) {
  const file = bytes(c.file_hex);
  check(wasm.localFileVersion(file) === 1, `header: ${c.name}`);
  check(hex(wasm.openLocalFile(key, c.role, c.owner, file)) === c.plaintext_hex, `open: ${c.name}`);

  const sealed = wasm.sealLocalFile(key, c.role, c.owner, bytes(c.plaintext_hex)) as Uint8Array;
  check(hex(wasm.openLocalFile(key, c.role, c.owner, sealed)) === c.plaintext_hex, `round trip: ${c.name}`);
  check(sealed.length === file.length && hex(sealed) !== c.file_hex, `fresh nonce: ${c.name}`);

  for (const role of roles.filter((r) => r !== c.role)) {
    check(throws(() => wasm.openLocalFile(key, role, c.owner, file)), `wrong role ${role}: ${c.name}`);
  }
  check(throws(() => wasm.openLocalFile(key, c.role, otherOwner, file)), `wrong owner: ${c.name}`);
  check(throws(() => wasm.openLocalFile(otherKey, c.role, c.owner, file)), `wrong key: ${c.name}`);
  for (const at of [0, 4, 5, 29, file.length - 1]) {
    const bad = file.slice();
    bad[at] ^= 1;
    check(throws(() => wasm.openLocalFile(key, c.role, c.owner, bad)), `changed byte ${at}: ${c.name}`);
  }
}

const owner: string = fx.cases[0].owner;
for (const bad of fx.invalid_owners) {
  check(throws(() => wasm.sealLocalFile(key, 'pending-store', bad, new Uint8Array(1))), `invalid owner ${JSON.stringify(bad)}`);
}
for (const bad of fx.invalid_roles) {
  check(throws(() => wasm.sealLocalFile(key, bad, owner, new Uint8Array(1))), `invalid role ${JSON.stringify(bad)}`);
}
check(throws(() => wasm.sealLocalFile('00', 'pending-store', owner, new Uint8Array(1))), 'short key');
check(wasm.localFileVersion(new Uint8Array(Buffer.from('c29tZQ=='))) === undefined, 'base64 text has no header');
check(wasm.localFileVersion(new Uint8Array(Buffer.from('\x89TRL\x02', 'latin1'))) === 2, 'a newer version is reported');

// Only a Uint8Array is bytes. A string or array must not be sealed as zeros.
for (const bad of ['{"v":1}', [1, 2, 3], new ArrayBuffer(4), undefined, null]) {
  const name = Object.prototype.toString.call(bad);
  check(throws(() => wasm.sealLocalFile(key, 'pending-store', owner, bad)), `seal refuses ${name}`);
  check(throws(() => wasm.openLocalFile(key, 'pending-store', owner, bad)), `open refuses ${name}`);
  check(throws(() => wasm.localFileVersion(bad)), `version refuses ${name}`);
}
check(wasm.localFileVersion(Buffer.from('\x89TRL\x01', 'latin1')) === 1, 'a Node Buffer is accepted');

console.log(`\n1..${passed + failed}\n# pass ${passed}\n# fail ${failed}`);
process.exit(failed === 0 ? 0 : 1);
