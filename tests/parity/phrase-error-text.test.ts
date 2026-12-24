/**
 * A refused phrase must not show up in the thrown error (#926) — WASM/TS leg.
 *
 * Siblings: rust/totalreclaw-core/tests/phrase_error_text.rs (Rust),
 * tests/parity/test_phrase_error_text.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx phrase-error-text.test.ts
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}

// A public BIP-39 test vector (all-0x7f entropy): its words are distinctive.
const VECTOR = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const WRONG = 'qzxvbnm';
const WORDS = [WRONG, 'winner', 'sausage', 'yellow'];
const withWrongWord = (i: number) => VECTOR.split(' ').map((w, j) => (j === i ? WRONG : w)).join(' ');

const STRICT: Record<string, (p: string) => unknown> = {
  deriveKeysFromMnemonic: (p) => wasm.deriveKeysFromMnemonic(p),
  deriveLshSeed: (p) => wasm.deriveLshSeed(p, '00'.repeat(32)),
  deriveEoa: (p) => wasm.deriveEoa(p),
  deriveEoaAddress: (p) => wasm.deriveEoaAddress(p),
  deriveBundleFromMnemonic: (p) =>
    wasm.deriveBundleFromMnemonic(p, 100n, 'test', '0x0000000000000000000000000000000000000001'),
};
const ALL = { ...STRICT, deriveKeysFromMnemonicLenient: (p: string) => wasm.deriveKeysFromMnemonicLenient(p) };

const thrown = (f: () => unknown): any => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return null;
};

for (const [name, call] of Object.entries(ALL)) {
  for (const i of [0, 5, 11]) {
    const error = thrown(() => call(withWrongWord(i)));
    const text = error === null ? '' : [String(error), error.message, error.stack, inspect(error)].join('\n');
    check(error instanceof Error, `${name}: word ${i} is refused with an Error`);
    check(!WORDS.some((w) => text.includes(w)), `${name}: word ${i}: no word of the phrase in the error`);
  }
}

// The same text whichever word is wrong, so it carries no position.
for (const [name, call] of Object.entries(ALL)) {
  const messages = new Set([...Array(12).keys()].map((i) => thrown(() => call(withWrongWord(i)))?.message));
  check(messages.size === 1, `${name}: one message for every position`);
}

// A lone surrogate reaches Rust as U+FFFD. It is refused, never derived from.
for (const [name, call] of Object.entries(ALL)) {
  for (const phrase of [VECTOR.replace('winner', 'win\udcffner'), `${VECTOR}\udcff`, VECTOR.replace(' ', '\udcff')]) {
    check(thrown(() => call(phrase)) instanceof Error, `${name}: a lone surrogate is refused`);
  }
}

// A bad hex value is never quoted: it can be anything a caller passed as a key.
const BAD_HEX = 'ZZ' + '00'.repeat(31);
const HEX_CALLS: Record<string, () => unknown> = {
  deriveLshSeed: () => wasm.deriveLshSeed(VECTOR, BAD_HEX),
  computeAuthKeyHash: () => wasm.computeAuthKeyHash(BAD_HEX),
  encrypt: () => wasm.encrypt('text', BAD_HEX),
  decrypt: () => wasm.decrypt('text', BAD_HEX),
  blindIndexer: () => new wasm.WasmBlindIndexer(BAD_HEX),
  lshHasher: () => new wasm.WasmLshHasher(BAD_HEX, 8),
  lshHasherWithParams: () => wasm.WasmLshHasher.withParams(BAD_HEX, 8, 1, 1),
  signUserOpHash: () => wasm.signUserOp(BAD_HEX, '11'.repeat(32)),
  signUserOpKey: () => wasm.signUserOp('11'.repeat(32), BAD_HEX),
};
for (const [name, call] of Object.entries(HEX_CALLS)) {
  const message: string = thrown(call)?.message ?? '';
  check(/invalid .*hex$/i.test(message), `${name}: a fixed hex error (got: ${message})`);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
