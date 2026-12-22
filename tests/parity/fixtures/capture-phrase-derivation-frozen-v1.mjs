/**
 * Capture what the LAST CORE RELEASE BEFORE #926 derives from a set of stored
 * phrase forms, into phrase-derivation-frozen-v1.json.
 *
 * The output is frozen. It proves that no derivation output changed. Do NOT
 * regenerate it from a newer core: it must come from the published release.
 *
 *   mkdir /tmp/core-280 && cd /tmp/core-280
 *   npm pack @totalreclaw/core@2.8.0 && tar xzf totalreclaw-core-2.8.0.tgz
 *   node tests/parity/fixtures/capture-phrase-derivation-frozen-v1.mjs /tmp/core-280/package
 *
 * Every phrase below is a public BIP-39 test vector (Trezor vectors, or the
 * all-zero entropy phrase for the 15, 18 and 21 word lengths), or a form of
 * one with changed spacing, case or characters. Never add a real phrase.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgDir = process.argv[2];
if (!pkgDir) {
  console.error('usage: node capture-phrase-derivation-frozen-v1.mjs <@totalreclaw/core package dir>');
  process.exit(2);
}
const require = createRequire(import.meta.url);
const wasm = require(resolve(pkgDir, 'nodejs', 'totalreclaw_core.js'));
const version = require(resolve(pkgDir, 'package.json')).version;

const words = (n, last) => [...Array(n - 1).fill('abandon'), last];
const W = words(12, 'about');
const A12 = W.join(' ');
const BAD12 = words(12, 'abandon').join(' ');
const cut = (i, sep, w = W) => w.slice(0, i).join(' ') + sep + w.slice(i).join(' ');
const LEGAL = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
// Fullwidth "about": NFKD maps it to ASCII.
const FULLWIDTH_ABOUT = '\uFF41\uFF42\uFF4F\uFF55\uFF54';

const inputs = [
  ['valid_12', A12],
  ['valid_12_legal', LEGAL],
  ['valid_15', words(15, 'address').join(' ')],
  ['valid_18', words(18, 'agent').join(' ')],
  ['valid_21', words(21, 'admit').join(' ')],
  ['valid_24', words(24, 'art').join(' ')],
  ['bad_checksum_12', BAD12],
  ['bad_checksum_15', words(15, 'about').join(' ')],
  ['bad_checksum_24', words(24, 'abandon').join(' ')],
  ['double_space', cut(3, '  ')],
  ['tab', cut(7, '\t')],
  ['newline', cut(6, '\n')],
  ['crlf', cut(6, '\r\n')],
  ['form_a_double_space_and_tab', W.slice(0, 3).join(' ') + '  ' + W.slice(3, 7).join(' ') + '\t' + W.slice(7).join(' ')],
  ['form_b_nbsp_everywhere', W.join('\u00A0')],
  ['form_c_one_nbsp', cut(4, '\u00A0')],
  ['form_d_leading_nel', '\u0085' + A12],
  ['nel_between', cut(4, '\u0085')],
  ['line_separator_between', cut(4, '\u2028')],
  ['em_space_between', cut(4, '\u2003')],
  ['ideographic_space_between', cut(4, '\u3000')],
  ['leading_and_trailing_ascii_space', ' ' + A12 + '\n'],
  ['leading_nbsp', '\u00A0' + A12],
  ['trailing_nel', A12 + '\u0085'],
  ['leading_feff', '\uFEFF' + A12],
  ['feff_between', cut(4, '\uFEFF')],
  ['zero_width_space', cut(4, '\u200B ')],
  ['fullwidth_word', words(12, FULLWIDTH_ABOUT).join(' ')],
  ['nfc_accented_word', words(12, 'about\u00E9'.normalize('NFC')).join(' ')],
  ['nfd_accented_word', words(12, 'about\u00E9'.normalize('NFD')).join(' ')],
  ['upper_case', A12.toUpperCase()],
  ['bad_checksum_double_space', cut(3, '  ', words(12, 'abandon'))],
  ['bad_checksum_nbsp', words(12, 'abandon').join('\u00A0')],
  ['wrong_count_11', words(11, 'abandon').join(' ')],
  ['wrong_count_13', words(13, 'about').join(' ')],
  ['unknown_word', words(12, 'notaword').join(' ')],
  ['empty', ''],
  ['whitespace_only', ' \t\u00A0\n'],
];

const attempt = (f) => {
  try {
    return f();
  } catch {
    return null;
  }
};
const pick = (o, ks) => Object.fromEntries(ks.map((k) => [k, o[k]]));
const KEYS = ['salt', 'auth_key', 'encryption_key', 'dedup_key'];
const ZERO_SALT = '00'.repeat(32);
const SMART_ACCOUNT = '0x0000000000000000000000000000000000000001';

const cases = inputs.map(([name, phrase]) => {
  const strict = attempt(() => pick(wasm.deriveKeysFromMnemonic(phrase), KEYS));
  const lenient = attempt(() => pick(wasm.deriveKeysFromMnemonicLenient(phrase), KEYS));
  return {
    name,
    phrase,
    // null = the release refused the input.
    strict,
    lenient,
    lsh_seed: attempt(() => wasm.deriveLshSeed(phrase, strict ? strict.salt : ZERO_SALT)),
    eoa: attempt(() => pick(wasm.deriveEoa(phrase), ['address', 'private_key'])),
    bundle: attempt(() => {
      const b = JSON.parse(wasm.deriveBundleFromMnemonic(phrase, 100n, 'fixture', SMART_ACCOUNT));
      return { vault: b.vault, signing: b.signing }; // provisioned_at is a timestamp
    }),
  };
});

const out = {
  meta: {
    description: 'Derivation outputs of the last core release before #926. Frozen: never regenerate from a newer core.',
    captured_from: `@totalreclaw/core@${version} (npm)`,
    captured_by: 'capture-phrase-derivation-frozen-v1.mjs',
    lsh_salt_when_strict_refuses: ZERO_SALT,
    bundle_inputs: { chain_id: 100, provisioned_by: 'fixture', smart_account: SMART_ACCOUNT },
  },
  cases,
};
// Escape everything outside ASCII so invisible characters show up in a diff.
const json = JSON.stringify(out, null, 2).replace(
  /[\u007f-\uffff]/g,
  (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
);
const target = join(dirname(fileURLToPath(import.meta.url)), 'phrase-derivation-frozen-v1.json');
writeFileSync(target, json + '\n');
console.log(`wrote ${cases.length} cases from core ${version} to ${target}`);
