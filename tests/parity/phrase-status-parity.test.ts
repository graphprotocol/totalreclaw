/**
 * Phrase status (#926) and derivation parity (#944) — WASM/TS leg.
 *
 * `fixtures/phrase-status-v1.json` and `fixtures/phrase-canonical-v1.json` come
 * from the independent generator `fixtures/generate-phrase-status-v1.py`.
 * `fixtures/phrase-derivation-frozen-v1.json` holds what @totalreclaw/core
 * 2.8.0 derives: no derivation output may change.
 *
 * Siblings: rust/totalreclaw-core/tests/phrase_parity.rs (Rust),
 * tests/parity/test_phrase_status_parity.py (PyO3).
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx phrase-status-parity.test.ts
 */
import { pbkdf2Sync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));
const load = (name: string) => JSON.parse(readFileSync(join(__dirname, 'fixtures', name), 'utf8'));
const status = load('phrase-status-v1.json');
const canonical = load('phrase-canonical-v1.json');
const frozen = load('phrase-derivation-frozen-v1.json');

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const attempt = <T>(f: () => T): T | null => {
  try {
    return f();
  } catch (e) {
    // A refusal is an Error from core. A TypeError is a broken call: never hide it.
    if (!(e instanceof Error) || e instanceof TypeError) throw e;
    return null;
  }
};
const pick = (o: any, ks: string[]) => Object.fromEntries(ks.map((k) => [k, o[k]]));
const KEYS = ['salt', 'auth_key', 'encryption_key', 'dedup_key'];
const keys = (p: string) => pick(wasm.deriveKeysFromMnemonic(p), KEYS);
const eoa = (p: string) => pick(wasm.deriveEoa(p), ['address', 'private_key']);

// 1. phraseStatus and canonicalPhrase.
for (const c of status.cases) {
  check(wasm.phraseStatus(c.phrase) === c.status, `status: ${c.name}`);
  check(wasm.canonicalPhrase(c.phrase) === c.canonical, `canonical: ${c.name}`);
}
// A lone surrogate reaches core as U+FFFD: classified, never thrown.
check(wasm.phraseStatus('abandon\udcff') === 'invalid', 'status: lone surrogate is invalid');
check(wasm.canonicalPhrase('abandon\udcff') === 'abandon\ufffd', 'canonical: lone surrogate becomes U+FFFD');
check(attempt(() => wasm.deriveKeysFromMnemonic('abandon\udcff')) === null, 'derivation refuses a lone surrogate');

// 2. Canonical input derives the independent values.
const want = canonical.canonical_input;
check(same(keys(want.phrase), want.keys), 'canonical input: keys');
check(wasm.deriveLshSeed(want.phrase, want.keys.salt) === want.lsh_seed, 'canonical input: LSH seed');
check(same(eoa(want.phrase), want.eoa), 'canonical input: EOA');

// 3. A stored phrase derives as before; its canonical form derives the single-space values.
for (const f of canonical.stored_forms) {
  check(same(keys(f.phrase), f.t_core.keys), `stored form ${f.form}: keys`);
  check(wasm.deriveLshSeed(f.phrase, f.t_core.keys.salt) === f.t_core.lsh_seed, `stored form ${f.form}: LSH seed`);
  check(same(eoa(f.phrase), f.t_core.eoa), `stored form ${f.form}: EOA`);
  check(wasm.canonicalPhrase(f.phrase) === want.phrase, `stored form ${f.form}: canonical form`);
}

// 4. No derivation output changed since the last release.
const inputs = frozen.meta.bundle_inputs;
for (const c of frozen.cases) {
  const strict = attempt(() => keys(c.phrase));
  const got: Record<string, unknown> = {
    strict,
    lenient: attempt(() => pick(wasm.deriveKeysFromMnemonicLenient(c.phrase), KEYS)),
    lsh_seed: attempt(() =>
      wasm.deriveLshSeed(c.phrase, strict ? (strict as any).salt : frozen.meta.lsh_salt_when_strict_refuses),
    ),
    eoa: attempt(() => eoa(c.phrase)),
    eoa_address: attempt(() => wasm.deriveEoaAddress(c.phrase)),
    bundle: attempt(() => {
      const b = JSON.parse(
        wasm.deriveBundleFromMnemonic(c.phrase, BigInt(inputs.chain_id), inputs.provisioned_by, inputs.smart_account),
      );
      return { vault: b.vault, signing: b.signing };
    }),
  };
  const changed = Object.keys(got).filter((k) => !same(got[k], c[k]));
  check(changed.length === 0, `unchanged: ${c.name}${changed.length ? ` (${changed.join(', ')})` : ''}`);
}

// 5. Every code point at either end: `valid` only if the core path (core trim +
// PBKDF2) and the JavaScript path (trim() + NFKD + PBKDF2) both give the
// canonical vault.
const jsSeed = (p: string) =>
  pbkdf2Sync(p.trim().normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512').toString('hex');
const validEnds = new Set<number>();
const splits: string[] = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  if (cp >= 0xd800 && cp <= 0xdfff) continue;
  const ch = String.fromCodePoint(cp);
  for (const p of [ch + want.phrase, want.phrase + ch]) {
    if (wasm.phraseStatus(p) !== 'valid') continue;
    validEnds.add(cp);
    if (!same(keys(p), want.keys) || jsSeed(p) !== want.seed) splits.push(`U+${cp.toString(16)}`);
  }
}
check(splits.length === 0, `every valid end gives one vault${splits.length ? ` (${splits.join(', ')})` : ''}`);
check(validEnds.size === 24 && validEnds.has(0x20) && !validEnds.has(0x85), `24 valid end characters (got ${validEnds.size})`);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
