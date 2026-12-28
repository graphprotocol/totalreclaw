/**
 * internal#573 (M5): pin / unpin / retype / set_scope refuse unless the target
 * fact is confirmed keyed (`Fact.indexScheme == 1`).
 *
 * The real `lookupFactIndexScheme` runs under a `fetch` mock; the dep is built
 * with the production composition (`createIndexSchemeLookup`). Ops are the real
 * `executePinOperation` / `executeRetype` / `executeSetScope`.
 *
 * The guard lookup follows the fact-id rules of #901 (`facts(where: { id_in,
 * owner })`, ids from core), so it finds a fact on DataEdge V1 and V2; the
 * second half runs the ops against the in-memory subgraph of each shape.
 */

import { keyAuth } from './helpers/key-auth';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executePinOperation, feedbackLogPath, type PinOpDeps } from '../src/tools/pin';
import { executeRetype, type MetadataOpDeps } from '../src/tools/retype';
import { executeSetScope } from '../src/tools/set-scope';
import { decisionsLogPath } from '../src/contradiction-sync';
import { buildV1ClaimBlob } from '../src/claims-helper';
import { lookupFactById, lookupFactIndexScheme, FACT_INDEX_SCHEME_QUERY } from '../src/subgraph/search';
import { FactIdError } from '../src/subgraph/fact-ids';
import { createRewriteLookup } from '../src/subgraph/fact-lookup';
import { clearReadBlock } from '../src/subgraph/read-block';
import { RecentWrites, recordSubmittedPayloads } from '../src/subgraph/recent-writes';
import { createIndexSchemeLookup, INDEX_SCHEME_UNCONFIRMED_MSG, INDEX_SCHEME_OLDER_MSG, MEMORY_REMOVED_MSG } from '../src/subgraph/index-scheme-guard';
import { confirmed } from './helpers/confirmed';
import { FakeSubgraph, type DataEdgeVersion } from './helpers/fake-subgraph';
import { MOCK_KEYED_TAGS } from './helpers/keyed-fixture';

const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-guard-test-'));
process.env.TOTALRECLAW_STATE_DIR = TEST_STATE_DIR;
afterAll(() => {
  try { fs.rmSync(TEST_STATE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.TOTALRECLAW_STATE_DIR;
});

const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const RELAY = 'https://relay.test';
const AUTH = 'ab'.repeat(32);
const ID = '7f3c2a10-6b1e-4c1f-9d2e-0000000000b1';
const hex = (s: string) => Buffer.from(s, 'utf-8').toString('hex');
const UNHEX = (h: string) => Buffer.from(h, 'hex').toString('utf-8');
const GENERIC_BLOCK = { status: 429, body: JSON.stringify({ error: 'read_quota_exceeded', message: 'x' }) };

interface Sent { query: string; variables: Record<string, unknown>; headers: Record<string, string> }
let sent: Sent[] = [];
let answer: (req: Sent) => { status?: number; body: unknown } = () => ({ body: {} });
const realFetch = globalThis.fetch;

beforeEach(() => {
  clearReadBlock(OWNER); // a read block from an earlier case must not leak
  sent = [];
  delete process.env.TOTALRECLAW_SUBGRAPH_URL;
  globalThis.fetch = (async (_url: unknown, init: { body?: string; headers?: Record<string, string> }) => {
    const b = JSON.parse(init?.body ?? '{}');
    const req = { query: b.query, variables: b.variables, headers: { ...(init?.headers ?? {}) } };
    sent.push(req);
    const a = answer(req);
    const text = typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
    return new Response(text, { status: a.status ?? 200 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; });

/**
 * One by-id answer in the #901 shape: rows of `facts(where: { id_in, owner })`.
 * `null` = the subgraph has no row.
 */
const rowAnswer = (row: Record<string, unknown> | null) => () => ({ body: { data: { facts: row ? [row] : [] } } });
const KEYED_ROW = { id: ID, owner: OWNER, isActive: true, indexScheme: 1 };

function claimBlob(pin: 'pinned' | 'unpinned' | undefined = undefined): string {
  return buildV1ClaimBlob({
    id: ID, text: 'Tidewater analytics moves to ClickHouse', type: 'claim', source: 'user', scope: 'work', importance: 8,
    ...(pin ? { pinStatus: pin } : {}),
  });
}

function harness(opts: { cache?: RecentWrites; blob?: string } = {}) {
  const cache = opts.cache ?? new RecentWrites();
  const submitted: Buffer[][] = [];
  const order: string[] = [];
  const blob = opts.blob ?? claimBlob();
  const deps: PinOpDeps & MetadataOpDeps = {
    owner: OWNER,
    sourceAgent: 'mcp-server',
    contentFingerprint: () => 'ab'.repeat(32),
    fetchFactById: async (id) => ({ id, encryptedBlob: hex(blob), encryptedEmbedding: null, decayScore: '1', timestamp: '1700000000', isActive: true }),
    decryptBlob: UNHEX,
    encryptBlob: hex,
    submitBatch: async (p) => { order.push('userop'); submitted.push(p); return { txHash: '0xabc', success: true }; },
    fetchIndexScheme: createIndexSchemeLookup({
      owner: OWNER,
      cache,
      lookupSubgraph: (id) => { order.push('guard'); return lookupFactIndexScheme(OWNER, id, RELAY, keyAuth('ab'.repeat(32))); },
    }),
    generateIndices: async () => ({ blindIndices: MOCK_KEYED_TAGS, encryptedEmbedding: 'e' }),
  };
  return { deps, cache, submitted, order };
}

const guardQueries = () => sent.filter((s) => s.query.includes('FactIndexScheme'));

type Op = { name: string; run: (deps: PinOpDeps & MetadataOpDeps) => Promise<Record<string, unknown>>; idKey: 'fact_id' | 'memory_id' };
const OPS: Op[] = [
  { name: 'pin', idKey: 'fact_id', run: (d) => executePinOperation(ID, 'pinned', d) as never },
  { name: 'unpin', idKey: 'fact_id', run: (d) => executePinOperation(ID, 'active', d, undefined, confirmed('unpin', ID)) as never },
  { name: 'retype', idKey: 'memory_id', run: (d) => executeRetype(ID, 'preference', d) as never },
  { name: 'set_scope', idKey: 'memory_id', run: (d) => executeSetScope(ID, 'personal', d) as never },
];
const blobFor = (op: string) => (op === 'unpin' ? claimBlob('pinned') : claimBlob());

describe('guard query', () => {
  test('is the dedicated query, with the exact selection', () => {
    expect(FACT_INDEX_SCHEME_QUERY.replace(/\s+/g, ' ').trim()).toBe(
      'query FactIndexScheme($ids: [ID!]!, $owner: Bytes!) { facts(where: { id_in: $ids, owner: $owner }, first: 5) { id owner isActive indexScheme } }',
    );
  });
});

for (const op of OPS) {
  describe(`${op.name}: guard`, () => {
    test('indexScheme 1 proceeds: exactly one guard query, sent before any UserOp', async () => {
      answer = rowAnswer(KEYED_ROW);
      const h = harness({ blob: blobFor(op.name) });
      const r = await op.run(h.deps);
      expect(r.success).toBe(true);
      expect(guardQueries()).toHaveLength(1);
      // #901: the ids core derives for the payload id (bare, then the V2 id), scoped by owner.
      expect(guardQueries()[0].variables).toEqual({ ids: [ID, `${OWNER}:${ID}`], owner: OWNER.toLowerCase() });
      expect(h.order).toEqual(['guard', 'userop']);
    });

    test('the guard request carries the scheme header and the wallet header', async () => {
      answer = rowAnswer(KEYED_ROW);
      await op.run(harness({ blob: blobFor(op.name) }).deps);
      expect(guardQueries()[0].headers['X-TotalReclaw-Index-Scheme']).toBe('1');
      expect(guardQueries()[0].headers['X-Wallet-Address']).toBe(OWNER);
    });

    const refusals: Array<[string, () => { status?: number; body: unknown }]> = [
      ['a GraphQL error body (old subgraph)', () => ({ body: { errors: [{ message: 'Cannot query field "indexScheme" on type "Fact"' }] } })],
      ['no row', () => ({ body: { data: { facts: [] } } })],
      ['indexScheme 0', () => ({ body: { data: { facts: [{ ...KEYED_ROW, indexScheme: 0 }] } } })],
      ['indexScheme missing', () => ({ body: { data: { facts: [{ id: ID, owner: OWNER, isActive: true }] } } })],
      ['indexScheme 2', () => ({ body: { data: { facts: [{ ...KEYED_ROW, indexScheme: 2 }] } } })],
      ['owner mismatch', () => ({ body: { data: { facts: [{ ...KEYED_ROW, owner: '0x' + 'ee'.repeat(20) }] } } })],
      ['an unreadable row (no isActive)', () => ({ body: { data: { facts: [{ id: ID, owner: OWNER, indexScheme: 1 }] } } })],
      ['a malformed body', () => ({ body: 'not json' })],
      ['a body with no data', () => ({ body: {} })],
      ['a relay 500', () => ({ status: 500, body: 'boom' })],
    ];
    for (const [label, a] of refusals) {
      test(`refuses on ${label}: nothing written, no UserOp, no token`, async () => {
        answer = a;
        const h = harness({ blob: blobFor(op.name) });
        const r = await op.run(h.deps);
        expect(r.success).toBe(false);
        expect(r.error).toBe(/^indexScheme (0|missing)$/.test(label) ? INDEX_SCHEME_OLDER_MSG : INDEX_SCHEME_UNCONFIRMED_MSG);
        expect(r.error_code).toBe('index_scheme_unconfirmed');
        expect(r[op.idKey]).toBe(ID);
        expect(h.submitted).toHaveLength(0);
        expect(r.confirm_token).toBeUndefined();
      });
    }

    test('owner match is case-insensitive', async () => {
      answer = rowAnswer({ ...KEYED_ROW, owner: OWNER.toUpperCase().replace('0X', '0x') });
      const r = await op.run(harness({ blob: blobFor(op.name) }).deps);
      expect(r.success).toBe(true);
    });

    test('an inactive row is refused as already removed, and writes nothing', async () => {
      answer = rowAnswer({ ...KEYED_ROW, isActive: false });
      const h = harness({ blob: blobFor(op.name) });
      const r = await op.run(h.deps);
      expect(r.success).toBe(false);
      expect(r.error).toBe(MEMORY_REMOVED_MSG);
      expect(h.submitted).toHaveLength(0);
    });

    test('a read block is answered like one on the first read, and writes nothing', async () => {
      answer = () => ({ status: GENERIC_BLOCK.status, body: GENERIC_BLOCK.body });
      const h = harness({ blob: blobFor(op.name) });
      const r = await op.run(h.deps);
      expect(r.success).toBe(false);
      expect(r.error).toContain('the memory could not be read');
      expect(h.submitted).toHaveLength(0);
    });
  });
}

describe('refusal writes no feedback row', () => {
  test('pin of a prior formula-loser, refused: feedback.jsonl is not created', async () => {
    try { fs.rmSync(feedbackLogPath(), { force: true }); } catch { /* ignore */ }
    fs.mkdirSync(path.dirname(decisionsLogPath()), { recursive: true });
    const comp = { confidence: 0.85, corroboration: 1, recency: 0.5, validation: 0.7, weighted_total: 0.8 };
    fs.writeFileSync(decisionsLogPath(), JSON.stringify({
      ts: 1_776_000_000, entity_id: 'editor', new_claim_id: 'winner', existing_claim_id: ID, similarity: 0.5,
      action: 'supersede_existing', reason: 'new_wins', winner_score: 0.83, loser_score: 0.73,
      winner_components: comp, loser_components: comp, mode: 'active',
    }) + '\n');
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'pinned', harness().deps);
    expect(r.success).toBe(false);
    expect(fs.existsSync(feedbackLogPath())).toBe(false);
  });
});

describe('idempotent no-op makes no guard query', () => {
  test('pin of an already pinned fact', async () => {
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'pinned', harness({ blob: claimBlob('pinned') }).deps);
    expect(r.idempotent).toBe(true);
    expect(guardQueries()).toHaveLength(0);
  });
  test('unpin of an unpinned fact', async () => {
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'active', harness().deps);
    expect(r.idempotent).toBe(true);
    expect(guardQueries()).toHaveLength(0);
  });
  test('retype to the current type', async () => {
    answer = rowAnswer(null);
    const r = await executeRetype(ID, 'claim', harness().deps);
    expect(r.idempotent).toBe(true);
    expect(guardQueries()).toHaveLength(0);
  });
  test('set_scope to the current scope', async () => {
    answer = rowAnswer(null);
    const r = await executeSetScope(ID, 'work', harness().deps);
    expect(r.idempotent).toBe(true);
    expect(guardQueries()).toHaveLength(0);
  });
});

describe('the guard runs before the unpin / change confirmation ask', () => {
  test('unpin of a pinned fact with no token: refused by the guard, no confirm_token issued', async () => {
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'active', harness({ blob: claimBlob('pinned') }).deps);
    expect(r.error_code).toBe('index_scheme_unconfirmed');
    expect(r.confirm_token).toBeUndefined();
    expect(r.confirmation_required).toBeUndefined();
  });
  test('confirmed keyed fact then reaches the confirmation ask', async () => {
    answer = rowAnswer(KEYED_ROW);
    const r = await executePinOperation(ID, 'active', harness({ blob: claimBlob('pinned') }).deps);
    expect(r.success).toBe(false);
    expect(r.error_code).toBeUndefined();
    expect(r.confirm_token).toBeTruthy();
  });
});

describe('facts this process wrote pass without a query', () => {
  function rememberHere(cache: RecentWrites) {
    recordSubmittedPayloads(cache, OWNER, [{ id: ID, timestamp: new Date().toISOString(), encryptedBlob: hex(claimBlob()), decayScore: 1 }], { success: true });
  }
  for (const op of OPS.filter((o) => o.name !== 'unpin')) {
    test(`${op.name} on a fact in the process's write record: no guard query`, async () => {
      answer = rowAnswer(null); // a lagging indexer would say "no such fact"
      const cache = new RecentWrites();
      rememberHere(cache);
      const r = await op.run(harness({ cache }).deps);
      expect(r.success).toBe(true);
      expect(guardQueries()).toHaveLength(0);
    });
  }
  test('a different process (no record) queries and, on a lagging indexer, refuses', async () => {
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'pinned', harness().deps);
    expect(r.success).toBe(false);
    expect(guardQueries()).toHaveLength(1);
  });
  test('an expired record queries', async () => {
    let now = 0;
    const cache = new RecentWrites({ now: () => now });
    rememberHere(cache);
    now += 16 * 60_000;
    answer = rowAnswer(null);
    const r = await executePinOperation(ID, 'pinned', harness({ cache }).deps);
    expect(r.success).toBe(false);
    expect(guardQueries()).toHaveLength(1);
  });
  test('after a forget (tombstone record) the query runs', async () => {
    const cache = new RecentWrites();
    rememberHere(cache);
    cache.recordTombstone(OWNER, ID);
    answer = rowAnswer(null);
    const lookup = createIndexSchemeLookup({ owner: OWNER, cache, lookupSubgraph: (id) => lookupFactIndexScheme(OWNER, id, RELAY) });
    expect(await lookup(ID)).toBeNull();
    expect(guardQueries()).toHaveLength(1);
  });
});

// ── DataEdge V1 and V2: the guard lookup follows the fact-id rules (#901) ────

/** The production composition over a fake subgraph: both lookups are the real ones. */
function liveHarness() {
  const cache = new RecentWrites();
  const submitted: Buffer[][] = [];
  const deps: PinOpDeps & MetadataOpDeps = {
    owner: OWNER,
    sourceAgent: 'mcp-server',
    contentFingerprint: () => 'ab'.repeat(32),
    fetchFactById: createRewriteLookup({
      owner: OWNER, cache, retry: { totalMs: 0 }, log: () => {},
      lookupSubgraph: (id) => lookupFactById(OWNER, id, RELAY, keyAuth(AUTH)),
    }),
    decryptBlob: UNHEX,
    encryptBlob: hex,
    submitBatch: async (p) => { submitted.push(p); return { txHash: '0xabc', success: true }; },
    fetchIndexScheme: createIndexSchemeLookup({
      owner: OWNER, cache,
      lookupSubgraph: (id) => lookupFactIndexScheme(OWNER, id, RELAY, keyAuth(AUTH)),
    }),
    generateIndices: async () => ({ blindIndices: MOCK_KEYED_TAGS, encryptedEmbedding: 'e' }),
  };
  return { deps, cache, submitted };
}

const LIVE_OPS: Array<[string, 'fact_id' | 'memory_id', (id: string, d: PinOpDeps & MetadataOpDeps) => Promise<Record<string, unknown>>]> = [
  ['pin', 'fact_id', (id, d) => executePinOperation(id, 'pinned', d) as never],
  ['unpin', 'fact_id', (id, d) => executePinOperation(id, 'active', d, undefined, confirmed('unpin', ID)) as never],
  ['retype', 'memory_id', (id, d) => executeRetype(id, 'preference', d) as never],
  ['set_scope', 'memory_id', (id, d) => executeSetScope(id, 'personal', d) as never],
];
/** Field 1 (id) of a tombstone buffer: a one-byte key, a one-byte length, then the id. */
const protobufId = (b: Buffer) => b.subarray(2, 2 + b[1]).toString('latin1');

describe.each<DataEdgeVersion>(['v1', 'v2'])('guard on DataEdge %s', (version) => {
  const OTHER = '0x' + 'ee'.repeat(20);
  const V2_FORM = `${OWNER}:${ID}`;
  let sg: FakeSubgraph;
  beforeEach(() => { sg = new FakeSubgraph(version); sg.install(); });
  afterEach(() => sg.restore());

  test('the guard finds the fact by its payload id: ids from core, scoped by owner', async () => {
    sg.add({ payloadId: ID, owner: OWNER, indexScheme: 1 });
    expect(await lookupFactIndexScheme(OWNER, ID, RELAY, keyAuth(AUTH))).toBe(1);
    const q = sg.requests.at(-1)!;
    expect(q.query).toContain('indexScheme');
    expect(q.variables.owner).toBe(OWNER.toLowerCase());
    expect(q.variables.ids).toEqual(expect.arrayContaining([ID, V2_FORM]));
  });

  test('an unkeyed fact (scheme 0) does not pass the guard', async () => {
    sg.add({ payloadId: ID, owner: OWNER, indexScheme: 0 });
    expect(await lookupFactIndexScheme(OWNER, ID, RELAY, keyAuth(AUTH))).not.toBe(1);
  });

  test('a fact the subgraph gives no scheme is from an older version', async () => {
    sg.add({ payloadId: ID, owner: OWNER });
    expect(await lookupFactIndexScheme(OWNER, ID, RELAY, keyAuth(AUTH))).toBe(0);
  });

  test('a fact the subgraph does not return is refused', async () => {
    sg.add({ payloadId: ID, owner: OTHER, indexScheme: 1 });
    expect(await lookupFactIndexScheme(OWNER, ID, RELAY, keyAuth(AUTH))).toBeNull();
  });

  test("another account's id throws before any request", async () => {
    const before = sg.requests.length;
    await expect(lookupFactIndexScheme(OWNER, `${OTHER}:${ID}`, RELAY, keyAuth(AUTH))).rejects.toBeInstanceOf(FactIdError);
    expect(sg.requests.length).toBe(before);
  });

  for (const [name, idKey, run] of LIVE_OPS) {
    const given = (id: string) => (version === 'v2' ? V2_FORM : id);

    test(`${name} by the ${version === 'v2' ? 'V2' : 'payload'} form: a keyed fact passes the guard, the result carries the payload id`, async () => {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: hex(blobFor(name)), indexScheme: 1 });
      const h = liveHarness();
      const r = await run(given(ID), h.deps);
      expect(r.success).toBe(true);
      expect(r[idKey]).toBe(ID);
      expect(h.submitted).toHaveLength(1);
      // The tombstone is the first payload and names the payload id, never the composite form.
      expect(protobufId(h.submitted[0][0])).toBe(ID);
      expect(sg.requests.filter((q) => q.query.includes('FactIndexScheme'))).toHaveLength(1);
    });

    test(`${name}: an unkeyed fact is refused, nothing is written`, async () => {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: hex(blobFor(name)), indexScheme: 0 });
      const h = liveHarness();
      const r = await run(given(ID), h.deps);
      expect(r.success).toBe(false);
      expect(r.error_code).toBe('index_scheme_unconfirmed');
      expect(h.submitted).toHaveLength(0);
    });
  }
});

describe('indexScheme appears in exactly one query', () => {
  test('no src file has it in a query string except the guard query', () => {
    const SRC = path.join(__dirname, '..', 'src');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (!e.name.endsWith('.ts')) continue;
        const text = fs.readFileSync(full, 'utf8');
        for (const m of text.matchAll(/`([^`]*)`/g)) {
          if (m[1].includes('indexScheme') && /\b(query|fact|facts|blindIndexes)\b/.test(m[1]) && m[1].includes('{')) {
            hits.push(`${path.relative(SRC, full)}:${m[1].replace(/\s+/g, ' ').trim().slice(0, 60)}`);
          }
        }
      }
    };
    walk(SRC);
    expect(hits).toEqual([expect.stringContaining('subgraph/search.ts:query FactIndexScheme')]);
  });

  test('no other subgraph request body mentions indexScheme', async () => {
    const { searchSubgraph, searchSubgraphBroadened, getOwnerFactCount, getSubgraphFactCount, lookupFactById, fetchFactForForget } =
      await import('../src/subgraph/search');
    answer = () => ({ body: { data: { blindIndexes: [], facts: [], fact: null, globalStates: [] } } });
    await searchSubgraph(OWNER, ['t'], 10, RELAY, keyAuth('ab'));
    await searchSubgraphBroadened(OWNER, 10, RELAY, keyAuth('ab'));
    await getOwnerFactCount(OWNER, RELAY, keyAuth('ab'));
    await getSubgraphFactCount(OWNER, RELAY, keyAuth('ab'));
    await lookupFactById(OWNER, 'id', RELAY, keyAuth('ab'));
    await fetchFactForForget(OWNER, 'id', RELAY, keyAuth('ab'));
    expect(sent.length).toBeGreaterThan(5);
    expect(sent.filter((s) => s.query.includes('indexScheme'))).toEqual([]);
  });
});

describe('refusal text', () => {
  test('does not suggest saving the memory again', () => {
    expect(INDEX_SCHEME_UNCONFIRMED_MSG.toLowerCase()).not.toMatch(/save|remember|store it again|re-?add/);
  });
});
