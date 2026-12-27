/**
 * Fact ids on DataEdge V1 and V2 (port of the Python reference, public #874).
 *
 * V1 keys a fact by the payload id, V2 by `<owner lowercase>:<payload id>`.
 * Every flow below runs against an in-memory subgraph that answers the REAL
 * query code (fetchFactById, searchSubgraph, confirmIndexed, exportAllFacts)
 * in both shapes, and applies the protobuf payloads the pin / retype /
 * set_scope operations write (tombstone first, then the new fact).
 *
 * Rules checked:
 *   - input accepts either id form, in any case of the owner address;
 *   - results, tombstones, `superseded_by` and confirm tokens carry the
 *     payload id; raw subgraph ids stay inside query code;
 *   - another account's id is refused before any write (and before a query);
 *   - a fact the subgraph does not return is never read as "not pinned";
 *   - a forget is confirmed only by an inactive row, never by a missing one.
 *
 * Ledgers (decisions.jsonl) are covered in contradiction/fact-id-ledger.test.ts.
 *
 * Run with: npx tsx subgraph/fact-ids-v1-v2.test.ts
 */

const { CONFIG } = await import('../config.js');
CONFIG.serverUrl = 'https://relay.test';
CONFIG.pageSize = 50;

const { searchSubgraph, searchSubgraphBroadened, fetchFactById, fetchFactByIdAnyState } = await import('./subgraph-search.js');
const { getDigestRecencyProbe } = await import('../digest/digest-sync.js');
const { confirmIndexed } = await import('./confirm-indexed.js');
const { ownPayloadId, toPayloadId, lookupIds, byPayloadId } = await import('./fact-ids.js');
const { executePinOperation } = await import('../memory/pin.js');
const { executeRetype, executeSetScope } = await import('../memory/retype-setscope.js');
const { gateExplicitSave } = await import('../memory/explicit-gate.js');
const { planFactWrite } = await import('../extraction/store-plan.js');
const { exportAllFacts } = await import('../cli/tr-cli-export-helper.js');
const { encrypt } = await import('../crypto/crypto.js');

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.error(`not ok ${n} - ${name}`);
    failed++;
    process.exitCode = 1;
  }
}
function eq<T>(actual: T, expected: T, name: string): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) console.error(`  expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  check(ok, name);
}

const OWNER = '0xAbC0000000000000000000000000000000000001'; // checksum-ish mixed case
const OWNER_LC = OWNER.toLowerCase();
const OTHER = '0xdef0000000000000000000000000000000000002';
const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

eq(ownPayloadId(OWNER, ID), ID, 'ownPayloadId: bare id stays');
eq(ownPayloadId(OWNER, `${OWNER_LC}:${ID}`), ID, 'ownPayloadId: V2 id -> payload id');
eq(ownPayloadId(OWNER, `${OWNER}:${ID}`), ID, 'ownPayloadId: mixed-case owner prefix');
eq(ownPayloadId(OWNER, `${OWNER.toUpperCase().replace('0X', '0x')}:${ID}`), ID, 'ownPayloadId: upper-case owner prefix');
eq(ownPayloadId(OWNER_LC, `  ${OWNER}:${ID}  `), ID, 'ownPayloadId: trims, owner in any case');
eq(toPayloadId(OWNER, `${OWNER_LC}:${ID}`), ID, 'toPayloadId: subgraph row id -> payload id');
eq(toPayloadId(OWNER, `${OTHER}:${ID}`), `${OTHER}:${ID}`, 'toPayloadId: foreign prefix stays');
eq(toPayloadId('not-an-address', `${OWNER_LC}:${ID}`), `${OWNER_LC}:${ID}`, 'toPayloadId: no Smart Account address -> id unchanged');
eq(lookupIds(OWNER, ID), [ID, `${OWNER_LC}:${ID}`], 'lookupIds: payload id then V2 id');
eq(lookupIds(OWNER, `${OWNER}:${ID}`), [ID, `${OWNER_LC}:${ID}`], 'lookupIds: composite input gives the same two ids');
for (const [label, v] of [
  ['another account', `${OTHER}:${ID}`],
  ['empty', ''],
  ['blank', '   '],
] as const) {
  let threw = false;
  try {
    ownPayloadId(OWNER, v);
  } catch {
    threw = true;
  }
  check(threw, `ownPayloadId refuses ${label}`);
}
{
  let threw = false;
  try {
    ownPayloadId('0xowner', ID);
  } catch {
    threw = true;
  }
  check(threw, 'ownPayloadId refuses an owner that is not an address');
}
{
  const rows = [{ id: `${OWNER_LC}:${ID}` }, { id: ID }, { id: `${OWNER_LC}:${ID2}` }];
  const m = byPayloadId(OWNER, rows);
  eq([...m.keys()], [ID, ID2], 'byPayloadId: keyed by payload id, in order');
  eq(m.get(ID)!.id, ID, 'byPayloadId: both forms of one id -> the bare row wins');
}

// ---------------------------------------------------------------------------
// In-memory subgraph, V1- and V2-shaped
// ---------------------------------------------------------------------------

type Mode = 'V1' | 'V2';

interface Row {
  id: string; // raw subgraph id
  owner: string;
  encryptedBlob: string;
  encryptedEmbedding: string | null;
  decayScore: string;
  timestamp: string;
  createdAt: string;
  isActive: boolean;
  contentFp: string;
  sequenceId: string;
  version: number;
  blockNumber: string;
}

class FakeSubgraph {
  rows = new Map<string, Row>();
  queries: Array<{ query: string; variables: Record<string, any> }> = [];
  failNext = 0;
  constructor(public mode: Mode) {}

  rawId(owner: string, payloadId: string): string {
    return this.mode === 'V1' ? payloadId : `${owner.toLowerCase()}:${payloadId}`;
  }

  seed(owner: string, payloadId: string, plaintext: string, opts: { active?: boolean; rawId?: string } = {}): Row {
    const id = opts.rawId ?? this.rawId(owner, payloadId);
    const row: Row = {
      id,
      owner: owner.toLowerCase(),
      encryptedBlob: Buffer.from(plaintext, 'utf8').toString('hex'),
      encryptedEmbedding: null,
      decayScore: '0.8',
      timestamp: '1700000000',
      createdAt: '1700000000',
      isActive: opts.active ?? true,
      contentFp: '',
      sequenceId: '1',
      version: 4,
      blockNumber: '100',
    };
    this.rows.set(id, row);
    return row;
  }

  /** Apply the protobuf payloads of one batch: tombstone first (when `tombstoneFirst`), then facts. */
  applyBatch(owner: string, payloads: Buffer[], tombstoneFirst: boolean): string[] {
    const ids: string[] = [];
    payloads.forEach((p, i) => {
      const id = payloadIdOf(p);
      ids.push(id);
      const raw = this.rawId(owner, id);
      if (tombstoneFirst && i === 0) {
        const row = this.rows.get(raw);
        if (row) {
          row.isActive = false;
          row.encryptedBlob = '00';
        }
        // The V2 mapping also resolves a tombstone of a V1-written composite id.
      } else {
        this.seed(owner, id, 'new fact');
      }
    });
    return ids;
  }

  handle(query: string, variables: Record<string, any>): any {
    this.queries.push({ query, variables });
    if (/blindIndexes\s*\(/.test(query)) {
      const hits = [...this.rows.values()].filter((r) => r.isActive && r.owner === String(variables.owner).toLowerCase());
      return { blindIndexes: hits.map((r) => ({ id: `h:${r.id}`, fact: { id: r.id, isActive: r.isActive } })) };
    }
    if (/id_in/.test(query)) {
      const ids = new Set<string>(variables.ids);
      const owner = String(variables.owner).toLowerCase();
      const rows = [...this.rows.values()].filter(
        (r) => ids.has(r.id) && r.owner === owner && (!/isActive:\s*true/.test(query) || r.isActive),
      );
      return { facts: rows };
    }
    if (/facts\s*\(/.test(query)) {
      const owner = String(variables.owner).toLowerCase();
      // The export pages by id (`id_gt`) until an empty page.
      const rows = [...this.rows.values()].filter((r) => r.owner === owner && (!/isActive:\s*true/.test(query) || r.isActive) && r.id > (variables.lastId ?? ''));
      return { facts: rows.sort((x, y) => (x.id < y.id ? -1 : 1)) };
    }
    return {};
  }
}

/** Field 1 (id) of a FactPayload protobuf. */
function payloadIdOf(buf: Buffer): string {
  let pos = 0;
  const varint = (): number => {
    let r = 0;
    let shift = 0;
    for (;;) {
      const b = buf[pos++];
      r |= (b & 0x7f) << shift;
      if (!(b & 0x80)) return r;
      shift += 7;
    }
  };
  while (pos < buf.length) {
    const tag = varint();
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) varint();
    else if (wire === 2) {
      const len = varint();
      if (field === 1) return buf.subarray(pos, pos + len).toString('utf8');
      pos += len;
    } else throw new Error(`unexpected wire type ${wire}`);
  }
  throw new Error('no field 1');
}

function install(sg: FakeSubgraph): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body ?? '{}'));
    if (sg.failNext > 0) {
      sg.failNext--;
      return new Response('boom', { status: 500 });
    }
    return new Response(JSON.stringify({ data: sg.handle(query, variables) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const PLAIN = JSON.stringify({ t: 'User lives in Lisbon', c: 'fact', cf: 0.9, i: 7, sa: 'openclaw-plugin', ea: '2026-01-01T00:00:00.000Z' });
const PINNED_PLAIN = JSON.stringify({ t: 'User lives in Lisbon', c: 'fact', cf: 0.9, i: 7, sa: 'openclaw-plugin', ea: '2026-01-01T00:00:00.000Z', st: 'p' });

function depsFor(sg: FakeSubgraph, writes: Buffer[][]) {
  return {
    owner: OWNER,
    sourceAgent: 'test',
    fetchFactById: (id: string) => fetchFactById(OWNER, id),
    decryptBlob: (hex: string) => Buffer.from(hex.replace(/^0x/, ''), 'hex').toString('utf8'),
    encryptBlob: (plain: string) => Buffer.from(plain, 'utf8').toString('hex'),
    submitBatch: async (payloads: Buffer[]) => {
      writes.push(payloads);
      sg.applyBatch(OWNER, payloads, true);
      return { txHash: '0x' + 'a'.repeat(64), success: true };
    },
    fingerprint: () => 'f'.repeat(64),
    generateIndices: async () => ({ blindIndices: ['aa'.repeat(32)] }),
  };
}
const FAST = { pollIntervalMs: 5, timeoutMs: 1500 };

// ---------------------------------------------------------------------------
// Every flow, on both shapes
// ---------------------------------------------------------------------------

for (const mode of ['V1', 'V2'] as Mode[]) {
  const tag = (s: string): string => `${mode}: ${s}`;

  // --- search / by-id reads -------------------------------------------------
  {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN);
    const restore = install(sg);
    try {
      const hits = await searchSubgraph(OWNER, ['t1'], 10);
      eq(hits.map((h) => h.id), [ID], tag('searchSubgraph returns payload ids'));
      const broad = await searchSubgraphBroadened(OWNER, 10);
      eq(broad.map((h) => h.id), [ID], tag('searchSubgraphBroadened returns payload ids'));
      // #954: the digest leaves its own row out by id, so both reads need one form.
      const probe = await getDigestRecencyProbe(OWNER, '', { searchSubgraphBroadened });
      check(probe.maxCreatedAt > 0, tag('digest probe sees the row'));
      eq(probe.excluding(hits[0].id).maxCreatedAt, 0, tag('digest probe excludes a row by the id of the other search'));

      for (const [label, input] of [
        ['bare', ID],
        ['composite', `${OWNER_LC}:${ID}`],
        ['checksum-cased composite', `${OWNER}:${ID}`],
      ] as const) {
        const row = await fetchFactById(OWNER, input);
        check(row !== null && row.id === ID, tag(`fetchFactById finds the fact by a ${label} id (result carries the payload id)`));
      }
      check(/\bcreatedAt\b/.test(sg.queries.at(-1)!.query), tag('the by-id query asks for createdAt (#954)'));
      const before = sg.queries.length;
      const foreign = await fetchFactById(OWNER, `${OTHER}:${ID}`);
      eq(foreign, null, tag("fetchFactById: another account's id reads as nothing"));
      eq(sg.queries.length, before, tag("another account's id is never queried"));
      eq(await fetchFactById(OWNER, ID2), null, tag('fetchFactById: unknown id -> null'));
    } finally {
      restore();
    }
  }

  // --- a row of another account never matches -------------------------------
  {
    const sg = new FakeSubgraph(mode);
    sg.seed(OTHER, ID, PLAIN); // same payload id, other owner
    const restore = install(sg);
    try {
      eq(await fetchFactById(OWNER, ID), null, tag("another account's row with the same payload id is not ours"));
    } finally {
      restore();
    }
  }

  // --- both forms came back (composite written on V1): the bare row wins ----
  if (mode === 'V1') {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN, { rawId: `${OWNER_LC}:${ID}` });
    const bare = sg.seed(OWNER, ID, PLAIN, { rawId: ID });
    bare.decayScore = '0.5';
    const restore = install(sg);
    try {
      const row = await fetchFactByIdAnyState(OWNER, ID);
      check(row?.id === ID && row.decayScore === '0.5', 'V1: both forms returned -> the payload-id row is the fact');
      const hits = await searchSubgraph(OWNER, ['t1'], 10);
      eq(hits.map((h) => h.id), [ID], 'V1: search lists the fact once');
    } finally {
      restore();
    }
  }

  // --- pin / unpin ------------------------------------------------------------
  for (const [label, input] of [
    ['bare', ID],
    ['composite', `${OWNER_LC}:${ID}`],
    ['upper-case composite', `${OWNER.toUpperCase().replace('0X', '0x')}:${ID}`],
  ] as const) {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN);
    const writes: Buffer[][] = [];
    const restore = install(sg);
    try {
      const r = await executePinOperation(input, 'pinned', depsFor(sg, writes), 'why', FAST);
      check(r.success === true, tag(`pin by ${label} id succeeds`));
      eq(r.fact_id, ID, tag(`pin by ${label} id: result carries the payload id`));
      eq(writes.length, 1, tag(`pin by ${label} id: one batch`));
      eq(payloadIdOf(writes[0][0]), ID, tag(`pin by ${label} id: the tombstone carries the payload id`));
      check(r.partial !== true, tag(`pin by ${label} id: confirmed against the ${mode} subgraph (not partial)`));
      const newRow = [...sg.rows.values()].find((x) => x.isActive);
      check(!!newRow && (mode === 'V1' ? newRow.id === r.new_fact_id : newRow.id === `${OWNER_LC}:${r.new_fact_id}`), tag(`pin by ${label} id: new fact id is a payload id`));
    } finally {
      restore();
    }
  }
  {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PINNED_PLAIN);
    const writes: Buffer[][] = [];
    const restore = install(sg);
    try {
      const r = await executePinOperation(`${OWNER_LC}:${ID}`, 'active', depsFor(sg, writes), undefined, FAST);
      check(r.success === true && r.new_status === 'active', tag('unpin by composite id succeeds'));
      eq(payloadIdOf(writes[0][0]), ID, tag('unpin: tombstone carries the payload id'));
    } finally {
      restore();
    }
  }
  {
    // Another account's id: refused before any write, and before any query.
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN);
    const writes: Buffer[][] = [];
    const restore = install(sg);
    try {
      const r = await executePinOperation(`${OTHER}:${ID}`, 'pinned', depsFor(sg, writes), undefined, FAST);
      check(r.success === false, tag("pin of another account's id fails"));
      eq(writes.length, 0, tag("pin of another account's id: nothing written"));
      eq(sg.queries.length, 0, tag("pin of another account's id: no query"));
      // A missing fact changes nothing and is an error, not "not pinned".
      const m = await executePinOperation(ID2, 'pinned', depsFor(sg, writes), undefined, FAST);
      check(m.success === false && /not found/i.test(m.error ?? ''), tag('pin of a missing fact: not found'));
      eq(writes.length, 0, tag('pin of a missing fact: nothing written'));
      // A failed read is the same: nothing is written.
      sg.failNext = 1;
      const f = await executePinOperation(ID, 'pinned', depsFor(sg, writes), undefined, FAST).then(() => null, (e: Error) => e);
      check(f?.name === 'VaultReadError', tag('pin with an unreadable subgraph fails as a failed read, not "not found"'));
      eq(writes.length, 0, tag('pin with an unreadable subgraph: nothing written'));
    } finally {
      restore();
    }
  }

  // --- retype / set_scope -----------------------------------------------------
  {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN);
    const writes: Buffer[][] = [];
    const restore = install(sg);
    try {
      const r = await executeRetype(`${OWNER_LC}:${ID}`, 'preference' as any, depsFor(sg, writes), FAST);
      check(r.success === true, tag('retype by composite id succeeds'));
      eq(r.fact_id, ID, tag('retype: result carries the payload id'));
      eq(payloadIdOf(writes[0][0]), ID, tag('retype: tombstone carries the payload id'));
      check(r.partial !== true, tag('retype: confirmed (not partial)'));
    } finally {
      restore();
    }
  }
  {
    const sg = new FakeSubgraph(mode);
    sg.seed(OWNER, ID, PLAIN);
    const writes: Buffer[][] = [];
    const restore = install(sg);
    try {
      const r = await executeSetScope(`${OWNER}:${ID}`, 'work' as any, depsFor(sg, writes), FAST);
      check(r.success === true, tag('set_scope by checksum-cased composite id succeeds'));
      eq(payloadIdOf(writes[0][0]), ID, tag('set_scope: tombstone carries the payload id'));
      const bad = await executeSetScope(`${OTHER}:${ID}`, 'work' as any, depsFor(sg, writes), FAST);
      check(bad.success === false, tag("set_scope of another account's id fails"));
      eq(writes.length, 1, tag("set_scope of another account's id: nothing more written"));
    } finally {
      restore();
    }
  }

  // --- forget confirmation: only an inactive row confirms ---------------------
  {
    const sg = new FakeSubgraph(mode);
    const restore = install(sg);
    try {
      const missing = await confirmIndexed(ID, { owner: OWNER, expect: 'inactive', pollIntervalMs: 5, timeoutMs: 60 });
      check(missing.indexed === false, tag('forget is NOT confirmed by a missing row'));
      sg.seed(OWNER, ID, PLAIN);
      const active = await confirmIndexed(ID, { owner: OWNER, expect: 'inactive', pollIntervalMs: 5, timeoutMs: 60 });
      check(active.indexed === false, tag('forget is NOT confirmed by an active row'));
      sg.rows.get(sg.rawId(OWNER, ID))!.isActive = false;
      for (const input of [ID, `${OWNER_LC}:${ID}`]) {
        const inactive = await confirmIndexed(input, { owner: OWNER, expect: 'inactive', pollIntervalMs: 5, timeoutMs: 500 });
        check(inactive.indexed === true, tag(`forget is confirmed by an inactive row (${input === ID ? 'bare' : 'composite'} id)`));
      }
      const wrongState = await confirmIndexed(ID, { owner: OWNER, expect: 'active', pollIntervalMs: 5, timeoutMs: 60 });
      check(wrongState.indexed === false, tag('expect=active is not met by an inactive row'));
      const noOwner = await confirmIndexed(ID, { pollIntervalMs: 5, timeoutMs: 60 });
      check(noOwner.indexed === false && /owner/.test(noOwner.lastError ?? ''), tag('confirmIndexed without an owner does not confirm'));
      const foreignQ = sg.queries.length;
      const foreign = await confirmIndexed(`${OTHER}:${ID}`, { owner: OWNER, expect: 'inactive', pollIntervalMs: 5, timeoutMs: 60 });
      check(foreign.indexed === false && sg.queries.length === foreignQ, tag("another account's id never confirms and is never queried"));
    } finally {
      restore();
    }
  }

  // --- export ---------------------------------------------------------------
  {
    const sg = new FakeSubgraph(mode);
    const key = Buffer.alloc(32, 7);
    const enc = (text: string): string => Buffer.from(encrypt(JSON.stringify({ text, metadata: {} }), key), 'base64').toString('hex');
    const row = sg.seed(OWNER, ID, '');
    row.encryptedBlob = enc('fact one');
    const restore = install(sg);
    try {
      const { facts: out } = await exportAllFacts(OWNER, 'ab'.repeat(32), key);
      eq(out.map((f) => f.id), [ID], tag('export lists payload ids'));
    } finally {
      restore();
    }
  }
}

// ---------------------------------------------------------------------------
// explicit remember `replaces`
// ---------------------------------------------------------------------------

{
  const calls: string[] = [];
  const baseDeps = {
    lookupReplaceTarget: async (id: string) => {
      calls.push(id);
      return { status: 'exists' as const, pinned: false };
    },
    embed: async () => null,
    loadCandidates: async () => [],
    threshold: 0.9,
    normalizeId: (id: string) => ownPayloadId(OWNER, id),
  };
  const ok = await gateExplicitSave(baseDeps, { text: 'x', replaces: `${OWNER}:${ID}` });
  check(ok.kind === 'proceed' && ok.replaceId === ID, 'replaces: composite id becomes the payload id');
  eq(calls, [ID], 'replaces: the lookup is by payload id');
  const bad = await gateExplicitSave(baseDeps, { text: 'x', replaces: `${OTHER}:${ID}` });
  check(bad.kind === 'stop' && bad.result.ok === false, "replaces: another account's id is refused");
  eq(calls.length, 1, "replaces: another account's id is not looked up");

  // A pinned replaces target: the confirm token subject is the payload id.
  const { ConfirmationStore } = await import('../memory/pin-confirm.js');
  let now = 1_000_000;
  const confirmStore = new ConfirmationStore(() => now);
  const pinnedDeps = { ...baseDeps, confirmStore, lookupReplaceTarget: async () => ({ status: 'exists' as const, pinned: true }) };
  const first = await gateExplicitSave(pinnedDeps, { text: 'new text', replaces: `${OWNER_LC}:${ID}` });
  check(first.kind === 'stop' && first.result.action === 'confirmation_required', 'replaces: a pinned target asks for confirmation');
  const token = first.kind === 'stop' ? String((first.result.details as any)?.confirm_token ?? '') : '';
  now += 60_000; // past the token's minimum age
  confirmStore.noteUserTurn(); // the user answered
  const second = await gateExplicitSave(pinnedDeps, { text: 'new text', replaces: ID, confirmToken: token });
  check(second.kind === 'proceed' && second.replaceId === ID, 'replaces: the confirm token of the composite form works with the bare id');
}

// ---------------------------------------------------------------------------
// store plan: ids from the model, pin state of a target outside the candidates
// ---------------------------------------------------------------------------

{
  const fact = (action: 'DELETE' | 'UPDATE', existingFactId: string) =>
    ({ text: 'x', type: 'fact', importance: 5, action, existingFactId, confidence: 0.9, source: 'auto-extraction' }) as any;
  const cand = (id: string, pinned: boolean) => ({ id, text: 't', embedding: null, importance: 5, decayScore: 1, createdAt: 0, version: 1, pinned });
  const mk = (over: Record<string, unknown>) => ({
    loadCandidates: async () => [cand(ID, true)],
    threshold: 0.9,
    gateEnabled: false,
    normalizeId: (id: string) => ownPayloadId(OWNER, id),
    ...over,
  });

  eq(await planFactWrite(fact('DELETE', `${OWNER_LC}:${ID}`), null, mk({})), { kind: 'skip', reason: 'pinned_target', matchId: ID }, 'plan: DELETE by composite id of a pinned fact is skipped (id normalized first)');
  eq((await planFactWrite(fact('DELETE', `${OTHER}:${ID}`), null, mk({}))).kind, 'skip', "plan: DELETE of another account's id is dropped");
  eq(await planFactWrite(fact('DELETE', `${OTHER}:${ID}`), null, mk({})), { kind: 'skip', reason: 'delete_without_id' }, "plan: ... as delete_without_id, nothing tombstoned");
  eq(await planFactWrite(fact('UPDATE', `${OTHER}:${ID}`), null, mk({})), { kind: 'store' }, "plan: UPDATE of another account's id is stored as an ADD");

  // Target outside the candidate list: its pin state is read by id.
  const outside = (state: 'pinned' | 'unpinned' | 'unknown') =>
    mk({
      loadCandidates: async () => [],
      lookupTargetPin: async () =>
        state === 'unknown' ? state : { pinned: state === 'pinned', text: 'stored', source: 'user-inferred' },
    });
  eq(await planFactWrite(fact('DELETE', ID2), null, outside('unknown')), { kind: 'skip', reason: 'target_unreadable', matchId: ID2 }, 'plan: DELETE of a fact the subgraph does not return is NOT read as unpinned');
  eq(await planFactWrite(fact('DELETE', ID2), null, outside('pinned')), { kind: 'skip', reason: 'pinned_target', matchId: ID2 }, 'plan: DELETE of a pinned target outside the candidates is skipped');
  eq(await planFactWrite(fact('DELETE', ID2), null, outside('unpinned')), { kind: 'delete', targetId: ID2 }, 'plan: DELETE of a verified unpinned target proceeds');
  eq(await planFactWrite(fact('UPDATE', ID2), null, outside('unknown')), { kind: 'store' }, 'plan: UPDATE of an unreadable target is stored as an ADD');
  eq(await planFactWrite(fact('UPDATE', ID2), null, outside('pinned')), { kind: 'store' }, 'plan: UPDATE of a pinned target is stored as an ADD');
  eq((await planFactWrite(fact('UPDATE', ID2), null, outside('unpinned'))) as any, { kind: 'store', replaceId: ID2, replaceSource: 'update' }, 'plan: UPDATE of a verified unpinned target replaces it');
  const throws = mk({ loadCandidates: async () => [], lookupTargetPin: async () => { throw new Error('down'); } });
  eq(await planFactWrite(fact('DELETE', ID2), null, throws), { kind: 'skip', reason: 'target_unreadable', matchId: ID2 }, 'plan: a failing pin lookup is "unknown", never "not pinned"');
}

console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
