/**
 * Tests for retype-setscope.ts — 3.3.1-rc.2 retype + set_scope operations.
 *
 * Covers:
 *   - validateRetypeArgs accepts / rejects well- and ill-formed inputs
 *   - validateSetScopeArgs accepts / rejects well- and ill-formed inputs
 *   - executeRetype: fetches existing, decrypts, mutates type, writes
 *     tombstone + new, returns previous/new type in result
 *   - executeSetScope: same, for scope
 *   - missing fact returns clear error
 *   - malformed blob returns clear error
 *   - submitBatch failure propagates as success=false
 *
 * Run with: npx tsx retype-setscope.test.ts
 */

import { Buffer } from 'node:buffer';

import {
  executeRetype,
  executeSetScope,
  validateRetypeArgs,
  validateSetScopeArgs,
  type RetypeSetScopeDeps,
} from './retype-setscope.js';

import {
  parseCurationCliArgs,
} from '../cli/tr-cli.js';
import {
  runCurationOp,
  type CurationParsedArgs,
} from './curation-op.js';

import {
  buildV1ClaimBlob,
  readClaimFromBlob,
  readV1Blob,
} from '../extraction/claims-helper.js';
import type { ConfirmIndexedOptions } from '../subgraph/confirm-indexed.js';

// Fast confirm-indexed stub — see memory/pin-unpin.test.ts for the full
// rationale. executeRetype / executeSetScope both end with a read-after-write
// poll of the LIVE subgraph (confirm-indexed.ts: default 1s poll / 30s timeout
// via a real network request); in CI there is no reachable subgraph, so every
// successful mutation burned the full 30s timeout and this file timed out the
// CI per-file budget. The assertions below cover mutation SEMANTICS only
// (new_fact_id, previous/new type+scope, tx_hash, payload counts) — none touch
// the confirm `partial` flag — so stubbing the poster to resolve "indexed" on
// the first poll weakens no assertion. Response matches the shape confirm.rs
// parses as active.
const FAST_CONFIRM_OPTS: ConfirmIndexedOptions = {
  pollIntervalMs: 0,
  timeoutMs: 1_000, // backstop only — poster resolves on attempt #1
  poster: async (_url, body) => {
    // Answer like the owner-scoped `id_in` query: the first requested id, active.
    const v = JSON.parse(body).variables as { ids: string[]; owner: string };
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ data: { facts: [{ id: v.ids[0], owner: v.owner, isActive: true }] } }),
    };
  },
};

// Wrappers so every call site gets the fast confirm opts without repeating the
// trailing positional arg at each site. Signatures mirror the exports minus
// the dev-only confirmOpts parameter.
async function retype(factId: string, newType: unknown, deps: RetypeSetScopeDeps) {
  return executeRetype(factId, newType as never, deps, FAST_CONFIRM_OPTS);
}
async function setScope(factId: string, newScope: unknown, deps: RetypeSetScopeDeps) {
  return executeSetScope(factId, newScope as never, deps, FAST_CONFIRM_OPTS);
}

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

// ---------------------------------------------------------------------------
// validateRetypeArgs
// ---------------------------------------------------------------------------

{
  const r = validateRetypeArgs({ fact_id: 'abc-123', new_type: 'preference' });
  assert(r.ok === true, 'validateRetypeArgs: accepts fact_id + new_type');
  if (r.ok) assert(r.newType === 'preference', 'validateRetypeArgs: newType=preference');
}

{
  const r = validateRetypeArgs({ factId: 'abc-123', newType: 'claim' });
  assert(r.ok === true, 'validateRetypeArgs: accepts camelCase variants');
}

{
  const r = validateRetypeArgs({ fact_id: 'abc-123', new_type: 'banana' });
  assert(r.ok === false, 'validateRetypeArgs: rejects invalid type');
}

{
  const r = validateRetypeArgs({ new_type: 'claim' });
  assert(r.ok === false, 'validateRetypeArgs: rejects missing fact_id');
}

{
  const r = validateRetypeArgs({ fact_id: '', new_type: 'claim' });
  assert(r.ok === false, 'validateRetypeArgs: rejects empty fact_id');
}

{
  const r = validateRetypeArgs(null);
  assert(r.ok === false, 'validateRetypeArgs: rejects null');
}

// ---------------------------------------------------------------------------
// validateSetScopeArgs
// ---------------------------------------------------------------------------

{
  const r = validateSetScopeArgs({ fact_id: 'abc-123', new_scope: 'work' });
  assert(r.ok === true, 'validateSetScopeArgs: accepts fact_id + new_scope');
  if (r.ok) assert(r.newScope === 'work', 'validateSetScopeArgs: newScope=work');
}

{
  const r = validateSetScopeArgs({ fact_id: 'abc-123', new_scope: 'health' });
  assert(r.ok === true, 'validateSetScopeArgs: accepts health');
}

{
  const r = validateSetScopeArgs({ fact_id: 'abc-123', new_scope: 'banana' });
  assert(r.ok === false, 'validateSetScopeArgs: rejects invalid scope');
}

{
  const r = validateSetScopeArgs({ fact_id: '', new_scope: 'work' });
  assert(r.ok === false, 'validateSetScopeArgs: rejects empty fact_id');
}

// ---------------------------------------------------------------------------
// CLI: parseCurationCliArgs — retype / set_scope argument parsing (bad-args)
// ---------------------------------------------------------------------------
// Covers the `tr retype` / `tr set_scope` subcommand arg parser added in #563.
// runCurationOp (success / not-found) is covered further below.

{
  const r = parseCurationCliArgs('retype', ['deadbeef-1234-5678-9abc-def012345678', 'preference']);
  assert(r.ok === true, 'cli-parse retype: factId + newType ok');
  if (r.ok) {
    assert(r.args.factId === 'deadbeef-1234-5678-9abc-def012345678', 'cli-parse retype: factId captured');
    assert(r.args.newType === 'preference', 'cli-parse retype: newType captured');
  }
}

{
  const r = parseCurationCliArgs('retype', ['deadbeef-1234-5678-9abc-def012345678', 'banana']);
  assert(r.ok === false, 'cli-parse retype: invalid type → fail');
  if (!r.ok) assert(/claim|preference|directive/i.test(r.error), 'cli-parse retype: error lists valid types');
}

{
  const r = parseCurationCliArgs('retype', ['deadbeef-1234-5678-9abc-def012345678']);
  assert(r.ok === false, 'cli-parse retype: missing newType → fail');
}

{
  const r = parseCurationCliArgs('retype', []);
  assert(r.ok === false, 'cli-parse retype: missing factId → fail');
}

{
  const r = parseCurationCliArgs('set_scope', ['deadbeef-1234-5678-9abc-def012345678', 'work']);
  assert(r.ok === true, 'cli-parse set_scope: factId + newScope ok');
  if (r.ok) {
    assert(r.args.factId === 'deadbeef-1234-5678-9abc-def012345678', 'cli-parse set_scope: factId captured');
    assert(r.args.newScope === 'work', 'cli-parse set_scope: newScope captured');
  }
}

{
  const r = parseCurationCliArgs('set_scope', ['deadbeef-1234-5678-9abc-def012345678', 'banana']);
  assert(r.ok === false, 'cli-parse set_scope: invalid scope → fail');
}

{
  const r = parseCurationCliArgs('set_scope', ['deadbeef-1234-5678-9abc-def012345678']);
  assert(r.ok === false, 'cli-parse set_scope: missing newScope → fail');
}

// ---------------------------------------------------------------------------
// executeRetype / executeSetScope — integration-style with mock deps
// ---------------------------------------------------------------------------

function buildMockDeps(opts: {
  existingV1Blob: string;
  submitShouldFail?: boolean;
  fetchReturnsNull?: boolean;
}): RetypeSetScopeDeps & {
  _captured: { payloads: Buffer[] | null; fetchCalls: string[] };
} {
  const captured = { payloads: null as Buffer[] | null, fetchCalls: [] as string[] };
  return {
    owner: '0x1111111111111111111111111111111111111111',
    sourceAgent: 'test',
    fetchFactById: async (factId: string) => {
      captured.fetchCalls.push(factId);
      if (opts.fetchReturnsNull) return null;
      return {
        id: factId,
        encryptedBlob: '0x' + Buffer.from(opts.existingV1Blob, 'utf-8').toString('hex'),
        encryptedEmbedding: null,
        decayScore: '1000000',
        timestamp: new Date().toISOString(),
        createdAt: '1741305600',
        isActive: true,
      };
    },
    decryptBlob: (hex: string) => {
      // "decrypt" = raw hex → utf-8 (mock)
      return Buffer.from(hex, 'hex').toString('utf-8');
    },
    encryptBlob: (plaintext: string) => {
      // "encrypt" = utf-8 → hex (mock)
      return Buffer.from(plaintext, 'utf-8').toString('hex');
    },
    submitBatch: async (payloads: Buffer[]) => {
      captured.payloads = payloads;
      if (opts.submitShouldFail) return { txHash: '0xfail', success: false };
      return { txHash: '0xfeedfeed', success: true };
    },
    fingerprint: () => 'f'.repeat(64),
    generateIndices: async (_text: string, _entities: string[]) => ({
      blindIndices: ['ab'.repeat(32), 'cd'.repeat(32)],
      encryptedEmbedding: 'testembedding',
    }),
    _captured: captured,
  };
}

// ── CLI runCurationOp: retype / set_scope (#563) ────────────────────────────
//
// runCurationOp is the CLI subcommand core behind `tr retype` / `tr set_scope`.
// It takes parsed args + injectable deps, delegates to executeRetype /
// executeSetScope, and normalizes the result into a CLI result object. Covers
// success + not-found; bad-args is covered by the parseCurationCliArgs tests
// above. FAST_CONFIRM_OPTS stubs the read-after-write subgraph poll.

// CLI retype success → ok:true, new_type set
{
  const v1Blob = buildV1ClaimBlob({
    id: 'cli-retype-1',
    text: 'I prefer PostgreSQL over MySQL',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
    importance: 7,
    confidence: 0.9,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const parsed: CurationParsedArgs = { op: 'retype', factId: 'cli-retype-1', newType: 'preference' };
  const r = await runCurationOp(parsed, deps, FAST_CONFIRM_OPTS);
  assert(r.ok === true, 'cli retype success: ok');
  assert(r.op === 'retype', 'cli retype success: op echoed');
  assert(r.fact_id === 'cli-retype-1', 'cli retype success: fact_id');
  assert(r.new_type === 'preference', 'cli retype success: new_type set');
  assert(r.previous_type === 'claim', 'cli retype success: previous_type captured');
  assert(typeof r.new_fact_id === 'string', 'cli retype success: new_fact_id set');
}

// Retype and set_scope hand the stored search vector to generateIndices.
for (const parsed of [
  { op: 'retype', factId: 'vec-1', newType: 'preference' },
  { op: 'set_scope', factId: 'vec-1', newScope: 'work' },
] as CurationParsedArgs[]) {
  const deps = buildMockDeps({
    existingV1Blob: buildV1ClaimBlob({
      id: 'vec-1', text: 'My manager is Alice', type: 'claim', source: 'user',
      createdAt: new Date().toISOString(), importance: 5, confidence: 0.9,
    }),
  });
  const read = deps.fetchFactById;
  deps.fetchFactById = async (id) => ({ ...(await read(id))!, encryptedEmbedding: 'stored-vector' });
  let handed: string | null | undefined;
  deps.generateIndices = async (_text, _names, stored) => {
    handed = stored;
    return { blindIndices: ['ab'.repeat(32)] };
  };
  const r = await runCurationOp(parsed, deps, FAST_CONFIRM_OPTS);
  assert(r.ok === true && handed === 'stored-vector', `${parsed.op}: the stored vector is handed over`);
}

// CLI set_scope success → ok:true, new_scope set
{
  const v1Blob = buildV1ClaimBlob({
    id: 'cli-scope-1',
    text: 'My manager is Alice',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
    importance: 5,
    confidence: 0.9,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const parsed: CurationParsedArgs = { op: 'set_scope', factId: 'cli-scope-1', newScope: 'work' };
  const r = await runCurationOp(parsed, deps, FAST_CONFIRM_OPTS);
  assert(r.ok === true, 'cli set_scope success: ok');
  assert(r.new_scope === 'work', 'cli set_scope success: new_scope set');
}

// CLI retype not-found → ok:false, clear error
{
  const deps = buildMockDeps({ existingV1Blob: '{}', fetchReturnsNull: true });
  const parsed: CurationParsedArgs = { op: 'retype', factId: 'missing-id', newType: 'preference' };
  const r = await runCurationOp(parsed, deps, FAST_CONFIRM_OPTS);
  assert(r.ok === false, 'cli retype missing: ok=false');
  assert(r.fact_id === 'missing-id', 'cli retype missing: fact_id echoed');
  assert(typeof r.error === 'string' && r.error.toLowerCase().includes('not found'), 'cli retype missing: error mentions not found');
}

// CLI set_scope not-found → ok:false, clear error
{
  const deps = buildMockDeps({ existingV1Blob: '{}', fetchReturnsNull: true });
  const parsed: CurationParsedArgs = { op: 'set_scope', factId: 'missing-id', newScope: 'work' };
  const r = await runCurationOp(parsed, deps, FAST_CONFIRM_OPTS);
  assert(r.ok === false, 'cli set_scope missing: ok=false');
  assert(typeof r.error === 'string' && r.error.toLowerCase().includes('not found'), 'cli set_scope missing: error mentions not found');
}

// Happy path — retype a claim to a preference
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-123',
    text: 'I prefer PostgreSQL over MySQL',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
    importance: 7,
    confidence: 0.9,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await retype('abc-123', 'preference', deps);
  assert(r.success, 'executeRetype: success');
  assert(r.fact_id === 'abc-123', 'executeRetype: fact_id preserved');
  assert(r.new_fact_id !== undefined && r.new_fact_id !== 'abc-123', 'executeRetype: new_fact_id allocated');
  assert(r.previous_type === 'claim', 'executeRetype: previous_type captured');
  assert(r.new_type === 'preference', 'executeRetype: new_type set');
  assert(r.tx_hash === '0xfeedfeed', 'executeRetype: tx_hash propagated');
  assert(deps._captured.payloads?.length === 2, 'executeRetype: submitted 2 payloads (tombstone + new)');
}

// Happy path — set scope to work
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-456',
    text: 'My manager is Alice',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
    importance: 5,
    confidence: 0.9,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await setScope('abc-456', 'work', deps);
  assert(r.success, 'executeSetScope: success');
  assert(r.new_scope === 'work', 'executeSetScope: new_scope set');
  // readV1Blob normalizes missing scope to 'unspecified' → that's what projectFromDecrypted reports.
  assert(r.previous_scope === 'unspecified', 'executeSetScope: previous_scope=unspecified (default when not set)');
  assert(deps._captured.payloads?.length === 2, 'executeSetScope: submitted 2 payloads');
}

// Fact not found
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-789',
    text: 'doesnt matter',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob, fetchReturnsNull: true });
  const r = await retype('abc-789', 'preference', deps);
  assert(!r.success, 'executeRetype: not-found → success=false');
  assert(r.error?.includes('not found') ?? false, 'executeRetype: error mentions not-found');
}

// Submit batch fails
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-err',
    text: 'stay here',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob, submitShouldFail: true });
  const r = await setScope('abc-err', 'work', deps);
  assert(!r.success, 'executeSetScope: submit-fails → success=false');
  assert(r.tx_hash === '0xfail', 'executeSetScope: failed tx hash surfaced');
}

// Invalid new_type
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-1',
    text: 'x',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await retype('abc-1', 'bogus' as unknown as 'claim', deps);
  assert(!r.success, 'executeRetype: invalid type → error');
}

// Invalid new_scope
{
  const v1Blob = buildV1ClaimBlob({
    id: 'abc-2',
    text: 'x',
    type: 'claim',
    source: 'user',
    createdAt: new Date().toISOString(),
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await setScope('abc-2', 'bogus' as unknown as 'work', deps);
  assert(!r.success, 'executeSetScope: invalid scope → error');
}

// Malformed blob (not parseable)
{
  const deps = buildMockDeps({ existingV1Blob: 'not json at all' });
  const r = await retype('abc-mal', 'preference', deps);
  assert(!r.success, 'executeRetype: malformed blob → success=false');
  assert(r.error?.toLowerCase().includes('blob') ?? false, 'executeRetype: error mentions blob');
}

// ---------------------------------------------------------------------------
// Issue #117 regression — set_scope writer/reader round-trip
//
// The original tests above only check that 2 payloads were submitted; they
// don't actually decode the *new* fact's blob and verify the export reader
// (`readClaimFromBlob`) can extract the new scope. Without this assertion,
// any future bug that drops the scope on the rewrite path or breaks the
// reader's v1 detection would silently pass the existing tests.
//
// The QA report for issue #117 was:
//   "agent reports set_scope success but export shows scope=unspecified"
//
// We lock down the contract: after set_scope, the export reader (which
// powers totalreclaw_export) MUST surface the new scope, not 'unspecified'.
// Covers v1-with-scope, v1-without-scope, v0-legacy, and pinned-fact paths.
// ---------------------------------------------------------------------------

function decodePayload(payload: Buffer): string {
  // Mock encryptBlob produces utf-8 → hex via Buffer; the protobuf encoder
  // wraps the bytes in field 4 (encrypted_blob, length-delimited). Recover
  // the inner JSON by scanning for the leading `{` and reading until `}`.
  // This avoids re-implementing the protobuf decoder here while still
  // exercising the real production write path.
  const bytes = payload.toString('binary');
  const start = bytes.indexOf('{');
  if (start === -1) return '';
  const end = bytes.lastIndexOf('}');
  if (end === -1 || end < start) return '';
  return bytes.substring(start, end + 1);
}

// Issue #117 R1: v1 blob with no scope → set_scope('health') →
// export reader sees scope='health'.
{
  const v1Blob = buildV1ClaimBlob({
    id: 'rt-1',
    text: 'I run every morning',
    type: 'commitment',
    source: 'user-inferred',
    createdAt: new Date().toISOString(),
    importance: 7,
    confidence: 0.85,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await setScope('rt-1', 'health', deps);
  assert(r.success, 'issue#117 R1: set_scope success');

  // The new (second) payload contains the new blob. Decode and verify with
  // the SAME reader the export tool uses (`readClaimFromBlob`).
  const newPayload = deps._captured.payloads?.[1];
  assert(newPayload !== undefined, 'issue#117 R1: new payload present');
  const newBlob = decodePayload(newPayload!);
  const exportView = readClaimFromBlob(newBlob);
  assert(
    exportView.metadata.scope === 'health',
    `issue#117 R1: export reader sees scope=health (got: ${exportView.metadata.scope})`,
  );
  assert(
    exportView.metadata.type === 'commitment',
    'issue#117 R1: export reader preserves type',
  );
}

// Issue #117 R2: v1 blob with scope='work' → set_scope('personal') →
// export reader sees scope='personal' (not 'work', not 'unspecified').
{
  const v1Blob = buildV1ClaimBlob({
    id: 'rt-2',
    text: 'I report to Alice',
    type: 'claim',
    source: 'user',
    scope: 'work',
    createdAt: new Date().toISOString(),
    importance: 8,
    confidence: 0.9,
  });
  const deps = buildMockDeps({ existingV1Blob: v1Blob });
  const r = await setScope('rt-2', 'personal', deps);
  assert(r.success, 'issue#117 R2: set_scope success');
  assert(r.previous_scope === 'work', 'issue#117 R2: previous_scope=work surfaced');

  const newPayload = deps._captured.payloads?.[1];
  const newBlob = decodePayload(newPayload!);
  const exportView = readClaimFromBlob(newBlob);
  assert(
    exportView.metadata.scope === 'personal',
    `issue#117 R2: export reader sees scope=personal (got: ${exportView.metadata.scope})`,
  );
}

// Issue #117 R3: v0 legacy blob (short-key) → set_scope('finance') →
// the upgrade path produces a v1 blob with scope='finance' surfaced
// by the export reader.
{
  const v0Blob = JSON.stringify({
    t: 'My budget is $100/week',
    c: 'fact',
    cf: 0.85,
    i: 6,
    sa: 'openclaw-plugin',
    ea: new Date().toISOString(),
  });
  const deps = buildMockDeps({ existingV1Blob: v0Blob });
  const r = await setScope('rt-3', 'finance', deps);
  assert(r.success, 'issue#117 R3: set_scope on v0 blob succeeds');

  const newPayload = deps._captured.payloads?.[1];
  const newBlob = decodePayload(newPayload!);
  const exportView = readClaimFromBlob(newBlob);
  assert(
    exportView.metadata.scope === 'finance',
    `issue#117 R3: export reader sees scope=finance after v0→v1 upgrade (got: ${exportView.metadata.scope})`,
  );
  assert(
    exportView.metadata.schema_version === '1.0',
    'issue#117 R3: upgraded blob carries schema_version',
  );
}

// Issue #117 R4: pin_status preservation — set_scope on a PINNED fact
// MUST preserve pin_status='pinned'. Without this, a pinned fact silently
// loses its immunity to auto-supersede after a metadata edit. Found while
// investigating #117 in the same write path as the reported scope bug.
{
  const pinnedBlob = buildV1ClaimBlob({
    id: 'rt-4',
    text: 'I prefer PostgreSQL',
    type: 'preference',
    source: 'user',
    scope: 'work',
    createdAt: new Date().toISOString(),
    importance: 9,
    confidence: 0.95,
    pinStatus: 'pinned',
  });
  const deps = buildMockDeps({ existingV1Blob: pinnedBlob });
  const r = await setScope('rt-4', 'health', deps);
  assert(r.success, 'issue#117 R4: set_scope on pinned fact succeeds');

  const newPayload = deps._captured.payloads?.[1];
  const newBlob = decodePayload(newPayload!);
  const v1View = readV1Blob(newBlob);
  assert(v1View !== null, 'issue#117 R4: new blob is a valid v1 blob');
  assert(
    v1View!.scope === 'health',
    `issue#117 R4: scope=health (got: ${v1View!.scope})`,
  );
  assert(
    v1View!.pinStatus === 'pinned',
    `issue#117 R4: pin_status='pinned' preserved across set_scope (got: ${v1View!.pinStatus})`,
  );
}

// Issue #117 R5: same pin_status preservation contract for retype.
{
  const pinnedBlob = buildV1ClaimBlob({
    id: 'rt-5',
    text: 'Always run lint before commit',
    type: 'directive',
    source: 'user',
    createdAt: new Date().toISOString(),
    importance: 9,
    pinStatus: 'pinned',
  });
  const deps = buildMockDeps({ existingV1Blob: pinnedBlob });
  const r = await retype('rt-5', 'commitment', deps);
  assert(r.success, 'issue#117 R5: retype on pinned fact succeeds');

  const newPayload = deps._captured.payloads?.[1];
  const newBlob = decodePayload(newPayload!);
  const v1View = readV1Blob(newBlob);
  assert(v1View !== null, 'issue#117 R5: new blob is a valid v1 blob');
  assert(
    v1View!.type === 'commitment',
    `issue#117 R5: type=commitment (got: ${v1View!.type})`,
  );
  assert(
    v1View!.pinStatus === 'pinned',
    `issue#117 R5: pin_status='pinned' preserved across retype (got: ${v1View!.pinStatus})`,
  );
}

// Protobuf field 2 (outer timestamp): field 1 (id) comes first, both short strings.
const outerTimestamp = (p: Buffer): string => p.subarray(4 + p[1], 4 + p[1] + p[3 + p[1]]).toString('utf8');

// ── #954: retype / set_scope keep metadata, expiry, agent_name and created_at ──
{
  const metadata = { session_id: 'sess-954', import_source: 'gemini' };
  const source = JSON.stringify({
    id: 'src-954', text: 'I prefer PostgreSQL over MySQL', type: 'claim', source: 'user',
    created_at: '2025-01-02T03:04:05.000Z', schema_version: '1.0',
    expires_at: '2030-01-01T00:00:00.000Z', agent_name: 'John', metadata,
  });
  for (const op of ['retype', 'set_scope'] as const) {
    const deps = buildMockDeps({ existingV1Blob: source });
    const r = op === 'retype'
      ? await retype('src-954', 'preference', deps)
      : await setScope('src-954', 'work', deps);
    assert(r.success === true, `#954 ${op}: success`);
    const out = JSON.parse(decodePayload(deps._captured.payloads![1]));
    assert(JSON.stringify(out.metadata) === JSON.stringify(metadata), `#954 ${op}: metadata kept`);
    assert(out.expires_at === '2030-01-01T00:00:00.000Z', `#954 ${op}: expires_at kept`);
    assert(out.agent_name === 'John', `#954 ${op}: agent_name kept`);
    assert(out.created_at === '2025-01-02T03:04:05.000Z', `#954 ${op}: created_at kept`);
    assert(outerTimestamp(deps._captured.payloads![1]) === '2025-03-07T00:00:00.000Z', `#954 ${op}: outer timestamp is the row's createdAt`);
  }
}

// ── #954: a row without createdAt publishes now, never the blob date ─────────
{
  const source = JSON.stringify({
    id: 'src-954', text: 'I prefer PostgreSQL over MySQL', type: 'claim', source: 'user',
    created_at: '2025-01-02T03:04:05.000Z', schema_version: '1.0',
  });
  for (const op of ['retype', 'set_scope'] as const) {
    const deps = buildMockDeps({ existingV1Blob: source });
    const lookup = deps.fetchFactById;
    deps.fetchFactById = async (id: string) => ({ ...(await lookup(id))!, createdAt: undefined });
    const before = new Date(Date.now() - 1000).toISOString();
    if (op === 'retype') await retype('src-954', 'preference', deps);
    else await setScope('src-954', 'work', deps);
    assert(outerTimestamp(deps._captured.payloads![1]) >= before, `#954 ${op}: without createdAt the public date is now`);
  }
}

// ── #954: pre-v1 rewrites keep the type, the pin and do not raise the source ──
{
  const codes: Array<[string, string]> = [
    ['fact', 'claim'], ['claim', 'claim'], ['ctx', 'claim'], ['dec', 'claim'], ['pref', 'preference'],
    ['rule', 'directive'], ['goal', 'commitment'], ['epi', 'episode'], ['sum', 'summary'],
  ];
  for (const [code, type] of codes) {
    const deps = buildMockDeps({
      existingV1Blob: JSON.stringify({ t: 'x y z', c: code, i: 7, st: 'p', sa: 'openclaw-plugin' }),
    });
    const r = await setScope('src-954', 'work', deps);
    assert(r.success === true, `#954 v0 ${code}: success`);
    const out = JSON.parse(decodePayload(deps._captured.payloads![1]));
    assert(out.type === type, `#954 v0 ${code}: type is ${type} (got ${out.type})`);
    assert(out.pin_status === 'pinned', `#954 v0 ${code}: pin kept`);
    assert(out.source === 'user-inferred', `#954 v0 ${code}: unknown source is user-inferred (got ${out.source})`);
  }
}

// ── #954: a v1 blob without schema_version (Rust core leaves "1.0" out) ──────
{
  const source = JSON.stringify({
    id: 'src-954', text: 'I prefer PostgreSQL over MySQL', type: 'preference', source: 'user',
    scope: 'work', volatility: 'stable', reasoning: 'it has JSONB', created_at: '2025-01-02T03:04:05.000Z',
    expires_at: '2030-01-01T00:00:00.000Z', agent_name: 'John', metadata: { session_id: 's' },
    entities: [{ name: 'PostgreSQL', type: 'tool' }],
  });
  for (const op of ['retype', 'set_scope'] as const) {
    const deps = buildMockDeps({ existingV1Blob: source });
    const r = op === 'retype'
      ? await retype('src-954', 'claim', deps)
      : await setScope('src-954', 'health', deps);
    assert(r.success === true, `#954 no schema_version ${op}: success (${r.error})`);
    if (!r.success) continue;
    const out = JSON.parse(decodePayload(deps._captured.payloads![1]));
    assert(out.reasoning === 'it has JSONB' && out.volatility === 'stable', `#954 no schema_version ${op}: fields kept`);
    assert(out.created_at === '2025-01-02T03:04:05.000Z', `#954 no schema_version ${op}: created_at kept`);
    assert(out.expires_at === '2030-01-01T00:00:00.000Z' && out.agent_name === 'John', `#954 no schema_version ${op}: expiry and name kept`);
    assert(out.metadata?.session_id === 's' && out.entities?.[0]?.name === 'PostgreSQL', `#954 no schema_version ${op}: metadata and entities kept`);
  }
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`# fail: ${failed}`);
console.log(`# ${passed}/${passed + failed} passed`);
if (failed > 0) {
  console.log('SOME TESTS FAILED');
  process.exit(1);
}
console.log('ALL TESTS PASSED');
