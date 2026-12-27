/**
 * No JSON function of the WASM core puts its input into an error (#1008).
 * PyO3 leg: tests/parity/test_json_error_text.py.
 *
 * Run (needs rust/totalreclaw-core/pkg from
 * `wasm-pack build --target nodejs --out-dir pkg --features wasm`):
 *   cd tests/parity && npx tsx json-error-text.test.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { inspect } from 'node:util';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const wasm = require(join(__dirname, '..', '..', 'rust', 'totalreclaw-core', 'pkg', 'totalreclaw_core.js'));

const MARKER = 'zzmarkerzz';
const WRONG = [`"${MARKER}"`, `["${MARKER}"]`];

const CLAIM = '{"t":"x","c":"fact","cf":0.9,"i":5,"sa":"a"}';
const WEIGHTS: string = wasm.defaultResolutionWeights();
const EMB = '[1.0]';
const KEY = '00'.repeat(32);
const DIGEST = '{"identity":"","top_claim_ids":[],"recent_decision_ids":[],"active_projects":[]}';
const F32 = new Float32Array([1]);
const NOW = 0n;

// [function, arguments, indexes of the arguments that are read as JSON]
const CASES: Array<[string, unknown[], number[]]> = [
  ['buildDedupContext', ['[]', '[]', '[]'], [0, 1, 2]],
  ['decideWrite', ['x', EMB, '[]', 'auto'], [1, 2]],
  ['planJudgedWrite', ['x', EMB, '[]'], [1, 2]],
  ['resolveJudgedWrite', ['x', '{"kind":"none"}', '[]'], [1, 2]],
  ['planForgetJudge', ['x', EMB, '[]'], [1, 2]],
  ['resolveForgetJudge', ['{"kind":"none"}', '[]'], [0, 1]],
  ['matchForgotten', ['x', EMB, '[]'], [1, 2]],
  ['forgetReleaseIds', ['x', EMB, '[]'], [1, 2]],
  ['buildDebriefPrompt', ['[]'], [0]],
  ['segmentSessions', ['[]', '[]', 1, 0.5], [0, 1]],
  ['canonicalizeClaim', [CLAIM], [0]],
  ['buildTemplateDigest', ['[]', NOW], [0]],
  ['buildDigestPrompt', ['[]'], [0]],
  ['assembleDigestFromLlm', [DIGEST, '[]', NOW], [0, 1]],
  ['computeScoreComponents', [CLAIM, NOW, WEIGHTS], [0, 2]],
  ['resolvePair', [CLAIM, 'a', CLAIM, 'b', NOW, WEIGHTS], [0, 2, 5]],
  ['detectContradictions', [CLAIM, 'a', EMB, '[]', 0.3, 0.85], [0, 2, 3]],
  ['applyFeedback', [WEIGHTS, '{}'], [0, 1]],
  ['serializeWeightsFile', ['{}'], [0]],
  ['parseWeightsFile', ['{}'], [0]],
  ['appendFeedbackToJsonl', ['', '{}'], [1]],
  ['feedbackToCounterexample', ['{}'], [0]],
  ['resolveWithCandidates', [CLAIM, 'a', EMB, '[]', WEIGHTS, 0.3, 0.85, NOW, 0.01], [0, 2, 3, 4]],
  ['buildDecisionLogEntries', ['[]', CLAIM, '{}', 'active', NOW], [0, 2]],
  ['filterShadowMode', ['[]', 'active'], [0]],
  ['encodeFactProtobuf', ['{}'], [0]],
  ['encodeFactProtobufKeyed', ['{}'], [0]],
  ['rerank', ['x', F32, '[]', 1], [2]],
  ['rerankWithConfig', ['x', F32, '[]', 1, false], [2]],
  ['validateMemoryClaimV1', ['{}'], [0]],
  ['pinBoost', ['"unpinned"', NOW, '{}'], [0, 2]],
  ['parseSearchResponse', ['{}'], [0]],
  ['parseBroadenedResponse', ['{}'], [0]],
  ['decryptAndRerank', ['[]', 'x', F32, KEY, 1], [0]],
  ['mergeExpansionResults', ['[]', 60], [0]],
  ['buildSingleCalldataFromPrepared', ['{}'], [0]],
  ['buildBatchCalldataFromPrepared', ['[]'], [0]],
  ['encodeBatchCall', ['[]'], [0]],
  ['encodeBatchCallTo', ['[]', `0x${'11'.repeat(20)}`], [0]],
  ['hashUserOp', ['{}', `0x${'00'.repeat(20)}`, 100n], [0]],
  ['findNearDuplicate', [F32, '[]', 0.85], [1]],
  ['findBestNearDuplicate', [EMB, '[]', 0.85], [0, 1]],
  ['clusterFacts', ['[]', 0.85], [0]],
  ['chunksToSummaries', ['[]'], [0]],
  ['buildProfileBatchPrompt', ['[]'], [0]],
  ['buildProfileMergePrompt', ['[]'], [0]],
  ['buildTriagePrompt', ['{}', '[]'], [0, 1]],
  ['enrichExtractionPrompt', ['{}', 'x'], [0]],
  ['wasmConfirmIndexedParse', ['{}'], [0]],
  // Not JSON text: a JavaScript value of the wrong shape.
  ['sortDedupTags', [[]], [0]],
];

let failed = 0;
let passed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) { console.log(`ok ${n} - ${name}`); passed++; } else { console.log(`not ok ${n} - ${name}`); failed++; }
}

function run(name: string, args: unknown[]): { threw: boolean; text: string } {
  try {
    return { threw: false, text: inspect(wasm[name](...args), { depth: 8 }) };
  } catch (error) {
    return { threw: true, text: `${String(error)}\n${inspect(error)}` };
  }
}

for (const [name, args, indexes] of CASES) {
  if (typeof wasm[name] !== 'function') { check(false, `${name} is exported`); continue; }
  for (const index of indexes) {
    const call = [...args];
    // A case that fails on an earlier argument would prove nothing.
    if (typeof args[index] === 'string') {
      call[index] = '{';
      const reached = run(name, call);
      check(reached.threw && reached.text.includes('line 1'), `${name}[${index}] reaches a parser`);
    }
    for (const wrong of WRONG) {
      // An array of strings is what this one takes.
      if (name === 'buildDebriefPrompt' && wrong.startsWith('[')) continue;
      call[index] = typeof args[index] === 'string' ? wrong : [{ [MARKER]: MARKER }];
      check(!run(name, call).text.includes(MARKER), `${name}[${index}] does not quote its input`);
    }
  }
}

// The export reader answers with a fixed code instead of throwing.
for (const input of ['{', ...WRONG]) {
  const got = run('readExportFile', [input]);
  check(!got.threw && got.text.includes('error') && !got.text.includes(MARKER), 'readExportFile does not quote its input');
}

// A billing number that is not a whole number from 0 is unknown, never 0.
for (const bad of [Number.NaN, '5', {}, -1, 1.5, null, undefined]) {
  for (const [limit, used] of [[bad, 0], [250, bad]]) {
    const got = JSON.parse(wasm.ownExportGate(true, 'free', limit, used, 1));
    check(got.allowed === false && got.reason === 'limit_unknown', `ownExportGate(${String(limit)}, ${String(used)})`);
  }
}
check(JSON.parse(wasm.ownExportGate(true, 'free', 250, 0, 1)).allowed === true, 'ownExportGate with numbers');
// The export reader's limit, on the same file as test_json_error_text.py.
const tooMany = wasm.readExportFile(`{"format":"totalreclaw-export","version":1,"facts":[${'{"a":0},'.repeat(200_000)}0]}`);
check(tooMany === '{"error":"too_many_entries","max_entries":200000}', 'readExportFile over the entry limit');
for (const bad of [true, 2 ** 32]) {
  check(JSON.parse(wasm.ownExportGate(true, 'free', bad, 0, 1)).reason === 'limit_unknown', `ownExportGate(${bad}, 0)`);
}

// Half an emoji: tests/parity/fixtures/half-emoji-v1.json pins these results for
// both bindings.
const half = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'half-emoji-v1.json'), 'utf8'));
for (const c of half.cases) {
  const got: Record<string, unknown> = {
    fingerprint: wasm.generateContentFingerprint(c.text, half.dedup_key),
    fingerprint_v2: wasm.generateContentFingerprintV2(c.text, half.dedup_key),
    stem_tags: new wasm.WasmBlindIndexer(half.dedup_key).stemTags(c.text),
    entity_tag: new wasm.WasmBlindIndexer(half.dedup_key).entityTag(c.text),
    parse_gemini: JSON.parse(JSON.stringify(wasm.parseGemini(c.text))),
    normalized: wasm.normalizeText(c.text),
    blind_indices: wasm.generateBlindIndices(c.text),
    match_forgotten: wasm.matchForgotten(c.text, 'null', half.forgotten_entries),
    forget_release_ids: wasm.forgetReleaseIds(c.text, 'null', half.forgotten_entries),
  };
  for (const [key, value] of Object.entries(got)) {
    check(JSON.stringify(value) === JSON.stringify(c[key]), `half an emoji, ${c.name}: ${key}`);
  }
}

console.log(`# ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
