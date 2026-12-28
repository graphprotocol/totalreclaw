/**
 * Fact ids on DataEdge V1 and V2. The V2 subgraph keys a fact by
 * `<owner lowercase>:<payload id>`, V1 by the bare payload id. Every flow runs
 * on an in-memory subgraph of each shape (tests/helpers/fake-subgraph.ts):
 * tools, results, caches and tokens carry the payload id; input accepts either
 * form in any case; another account's id is refused before any write; a fact
 * the subgraph does not return changes nothing; a forget is confirmed only by
 * an inactive row.
 */

import { keyAuth } from './helpers/key-auth';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildV1ClaimBlob } from '../src/claims-helper';
import { FakeSubgraph, type DataEdgeVersion } from './helpers/fake-subgraph';
import {
  FactIdError,
  ownPayloadId,
  ownPayloadIdOrRefusal,
  rowsByPayloadId,
  toPayloadId,
} from '../src/subgraph/fact-ids';
import {
  fetchFactById,
  fetchFactForForget,
  lookupFactById,
  searchSubgraph,
  searchSubgraphBroadened,
} from '../src/subgraph/search';
import { confirmIndexed } from '../src/subgraph/confirm-indexed';
import { RecentWrites, recordSubmittedPayloads } from '../src/subgraph/recent-writes';
import { createForgetLookup, createRewriteLookup } from '../src/subgraph/fact-lookup';
import { classifyForgetTarget, pinnedForgetResponse } from '../src/tools/forget';
import { executePinOperation, findDecisionForPin, type PinOpDeps } from '../src/tools/pin';
import { executeRetype, type MetadataOpDeps } from '../src/tools/retype';
import { executeSetScope } from '../src/tools/set-scope';
import { gateExplicitItem } from '../src/subgraph/explicit-remember';
import { pinConfirmation } from '../src/pin-confirm';

const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mcp-fact-ids-'));
process.env.TOTALRECLAW_STATE_DIR = TEST_STATE_DIR;
afterAll(() => {
  try { fs.rmSync(TEST_STATE_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
  delete process.env.TOTALRECLAW_STATE_DIR;
});

const OWNER = '0xAbC0000000000000000000000000000000000001'; // checksum-style mixed case
const LOWER = OWNER.toLowerCase();
const OTHER = '0x0000000000000000000000000000000000000009';
const RELAY = 'https://relay.test';
const AUTH = 'ab'.repeat(32);
const ID = '01900000-0000-7000-8000-000000000001';
const hex = (s: string) => Buffer.from(s, 'utf-8').toString('hex');
const unhex = (h: string) => Buffer.from(h, 'hex').toString('utf-8');

const claim = (pinned = false) =>
  hex(buildV1ClaimBlob({ text: 'drives a blue car', type: 'claim', source: 'user', ...(pinned ? { pinStatus: 'pinned' as const } : {}) }));

/** The three spellings of one id a caller may give. */
const forms = (id: string) => [id, `${LOWER}:${id}`, `${OWNER.toUpperCase().replace('0X', '0x')}:${id}`];

beforeEach(() => { delete process.env.TOTALRECLAW_SUBGRAPH_URL; });

describe.each<DataEdgeVersion>(['v1', 'v2'])('fact ids on DataEdge %s', (version) => {
  let sg: FakeSubgraph;
  beforeEach(() => { sg = new FakeSubgraph(version); sg.install(); });
  afterEach(() => sg.restore());

  // ── helpers ────────────────────────────────────────────────────────────────
  test('ownPayloadId: either form, any case, trimmed; foreign and empty refused', () => {
    for (const f of forms(ID)) expect(ownPayloadId(OWNER, `  ${f} `)).toBe(ID);
    expect(() => ownPayloadId(OWNER, `${OTHER}:${ID}`)).toThrow(FactIdError);
    expect(() => ownPayloadId(OWNER, '')).toThrow(FactIdError);
    expect(() => ownPayloadId(OWNER, `${LOWER}:`)).toThrow(FactIdError);
    expect(ownPayloadIdOrRefusal(OWNER, `${OTHER}:${ID}`).error).toMatch(/another account.*nothing was changed/);
  });

  // ── reads ──────────────────────────────────────────────────────────────────
  test('searchSubgraph returns payload ids', async () => {
    sg.add({ payloadId: ID, owner: OWNER, hashes: ['t1'] });
    sg.add({ payloadId: 'other', owner: OTHER, hashes: ['t1'] });
    const rows = await searchSubgraph(OWNER, ['t1'], 10, RELAY, keyAuth(AUTH));
    expect(rows.map((r) => r.id)).toEqual([ID]);
  });

  test('searchSubgraphBroadened returns payload ids', async () => {
    sg.add({ payloadId: ID, owner: OWNER });
    expect((await searchSubgraphBroadened(OWNER, 10, RELAY, keyAuth(AUTH))).map((r) => r.id)).toEqual([ID]);
  });

  test.each(forms(ID))('lookupFactById(%s) finds the fact and returns the payload id', async (given) => {
    sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim() });
    const r = await lookupFactById(OWNER, given, RELAY, keyAuth(AUTH));
    expect(r.state).toBe('active');
    if (r.state === 'active') expect(r.fact.id).toBe(ID);
    expect((await fetchFactById(OWNER, given, RELAY, keyAuth(AUTH)))?.id).toBe(ID);
    // The query is scoped by owner and carries the ids core derives.
    const q = sg.requests.at(-1)!;
    expect(q.query).toMatch(/\bcreatedAt\b/); // #954: a rewrite publishes it
    expect(q.variables.owner).toBe(LOWER);
    expect(q.variables.ids).toEqual(expect.arrayContaining([ID, `${LOWER}:${ID}`]));
  });

  test('lookupFactById: missing is absent, forgotten is inactive, another owner is absent', async () => {
    expect(await lookupFactById(OWNER, ID, RELAY, keyAuth(AUTH))).toEqual({ state: 'absent' });
    sg.add({ payloadId: ID, owner: OWNER, isActive: false });
    expect(await lookupFactById(OWNER, ID, RELAY, keyAuth(AUTH))).toEqual({ state: 'inactive' });
    sg.add({ payloadId: 'theirs', owner: OTHER });
    expect(await lookupFactById(OWNER, 'theirs', RELAY, keyAuth(AUTH))).toEqual({ state: 'absent' });
  });

  test('lookupFactById: another account\'s id throws before any request', async () => {
    const before = sg.requests.length;
    await expect(lookupFactById(OWNER, `${OTHER}:${ID}`, RELAY, keyAuth(AUTH))).rejects.toThrow(FactIdError);
    expect(sg.requests.length).toBe(before);
  });

  test.each(forms(ID))('fetchFactForForget(%s): row, payload id; null when no row', async (given) => {
    expect(await fetchFactForForget(OWNER, given, RELAY, keyAuth(AUTH))).toBeNull();
    sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim() });
    const row = await fetchFactForForget(OWNER, given, RELAY, keyAuth(AUTH));
    expect(row?.id).toBe(ID);
    expect(row?.isActive).toBe(true);
  });

  test('fetchFactForForget: an unreadable answer throws, it is not "missing"', async () => {
    sg.override = () => ({ facts: [{ id: ID }] }); // row without owner / isActive
    await expect(fetchFactForForget(OWNER, ID, RELAY, keyAuth(AUTH))).rejects.toThrow(/lookup failed/);
    sg.override = () => ({ nope: [] });
    await expect(fetchFactForForget(OWNER, ID, RELAY, keyAuth(AUTH))).rejects.toThrow(/lookup failed/);
  });

  // ── confirmation ───────────────────────────────────────────────────────────
  describe('confirmIndexed', () => {
    const run = (given: string, expect_: 'active' | 'inactive') =>
      confirmIndexed(given, {
        subgraphUrl: `${RELAY}/v1/subgraph`, walletAddress: OWNER, expect: expect_,
        timeoutMs: 30, pollIntervalMs: 5, poster: sg.confirmPoster(),
      });

    test.each(forms(ID))('active row confirms an active write (%s)', async (given) => {
      sg.add({ payloadId: ID, owner: OWNER });
      expect((await run(given, 'active')).indexed).toBe(true);
    });
    test('inactive row confirms a forget', async () => {
      sg.add({ payloadId: ID, owner: OWNER, isActive: false });
      expect((await run(ID, 'inactive')).indexed).toBe(true);
      expect((await run(ID, 'active')).indexed).toBe(false);
    });
    test('a missing row confirms nothing, a forget included', async () => {
      expect((await run(ID, 'inactive')).indexed).toBe(false);
      expect((await run(ID, 'active')).indexed).toBe(false);
    });
    test('an active row does not confirm a forget', async () => {
      sg.add({ payloadId: ID, owner: OWNER });
      expect((await run(ID, 'inactive')).indexed).toBe(false);
    });
    test('another owner\'s row is missing', async () => {
      sg.add({ payloadId: ID, owner: OTHER, isActive: false });
      expect((await run(ID, 'inactive')).indexed).toBe(false);
    });
  });

  // ── pin / unpin / retype / set_scope ───────────────────────────────────────
  function harness() {
    const cache = new RecentWrites();
    const submitted: Buffer[][] = [];
    const written: Array<{ id: string; encryptedBlob: string }> = [];
    const deps: PinOpDeps & MetadataOpDeps = {
      owner: OWNER,
      sourceAgent: 'mcp-server',
      fetchIndexScheme: async () => 1,
      contentFingerprint: () => 'ab'.repeat(32),
      fetchFactById: createRewriteLookup({
        owner: OWNER, cache, retry: { totalMs: 0 }, log: () => {},
        lookupSubgraph: (id) => lookupFactById(OWNER, id, RELAY, keyAuth(AUTH)),
      }),
      decryptBlob: unhex,
      encryptBlob: hex,
      submitBatch: async (p) => { submitted.push(p); return { txHash: '0xabc', success: true }; },
      generateIndices: async () => ({ blindIndices: [] }),
      recordWrites: (r) => { written.push(...r); recordSubmittedPayloads(cache, OWNER, r, { success: true }); },
    };
    return { cache, deps, submitted, written };
  }

  const ops: Array<[string, (id: string, deps: PinOpDeps & MetadataOpDeps) => Promise<{ success: boolean; error?: string; new_fact_id?: string; fact_id?: string; memory_id?: string }>]> = [
    ['pin', (id, d) => executePinOperation(id, 'pinned', d)],
    ['retype', (id, d) => executeRetype(id, 'directive', d)],
    ['set_scope', (id, d) => executeSetScope(id, 'work', d)],
  ];

  describe.each(ops)('%s', (_name, op) => {
    test.each(forms(ID))('by %s: succeeds, tombstone and result carry the payload id', async (given) => {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim() });
      const h = harness();
      const r = await op(given, h.deps);
      expect(r.success).toBe(true);
      expect(r.fact_id ?? r.memory_id).toBe(ID);
      expect(h.submitted).toHaveLength(1);
      const tombstone = h.written.find((w) => w.encryptedBlob === hex('tombstone'))!;
      expect(tombstone.id).toBe(ID);
      expect(h.written.every((w) => !w.id.includes(':'))).toBe(true);
      expect(h.cache.isTombstoned(OWNER, ID)).toBe(true);
    });

    test('another account\'s id is refused: nothing read, nothing written', async () => {
      const h = harness();
      const before = sg.requests.length;
      const r = await op(`${OTHER}:${ID}`, h.deps);
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/another account/);
      expect(h.submitted).toHaveLength(0);
      expect(sg.requests.length).toBe(before);
    });

    test('a fact the subgraph does not return changes nothing', async () => {
      const h = harness();
      const r = await op(ID, h.deps);
      expect(r.success).toBe(false);
      expect(h.submitted).toHaveLength(0);
    });
  });

  test('pin of a fact the subgraph does not return is not "not pinned": unpin changes nothing either', async () => {
    const h = harness();
    const r = await executePinOperation(`${LOWER}:${ID}`, 'active', h.deps);
    expect(r.success).toBe(false);
    expect(h.submitted).toHaveLength(0);
  });

  test('unpin of a pinned fact by the other form asks for the confirmation, token subject is the payload id', async () => {
    sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim(true) });
    const h = harness();
    const r = await executePinOperation(`${LOWER}:${ID}`, 'active', h.deps) as any;
    expect(r.success).toBe(false);
    expect(r.confirmation_required).toBe('pinned_unpin');
    expect(h.submitted).toHaveLength(0);
    // The same ask, spelled differently, redeems the same token subject.
    let now = 0;
    const { ConfirmationStore, CONFIRM_TOKEN_MIN_AGE_MS } = require('../src/pii');
    const store = new ConfirmationStore(() => now);
    const token = store.issue('pinned_unpin', ID);
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    const done = await executePinOperation(OWNER.toUpperCase().replace('0X', '0x') + ':' + ID, 'active', h.deps, undefined, { token, store });
    expect(done.success).toBe(true);
    expect(h.submitted).toHaveLength(1);
  });

  // ── forget ─────────────────────────────────────────────────────────────────
  describe('forget', () => {
    const lookup = (cache = new RecentWrites()) =>
      createForgetLookup({
        owner: OWNER, cache, retry: { totalMs: 0 }, log: () => {},
        fetchForForget: (id) => fetchFactForForget(OWNER, id, RELAY, keyAuth(AUTH)),
      });
    const decrypt = unhex;

    test.each(forms(ID))('by %s: existing active fact is found by its payload id', async (given) => {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim() });
      const payload = ownPayloadId(OWNER, given);
      expect(await classifyForgetTarget(() => lookup()(payload))).toBe('exists');
    });

    test('missing is not found, forgotten is inactive', async () => {
      expect(await classifyForgetTarget(() => lookup()(ID))).toBe('missing');
      sg.add({ payloadId: ID, owner: OWNER, isActive: false });
      expect(await classifyForgetTarget(() => lookup()(ID))).toBe('inactive');
    });

    test('a pinned fact asks first; the token subject is the payload id', async () => {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim(true) });
      const fact = await lookup()(ID);
      const ask = pinnedForgetResponse(fact as any, decrypt, ID, {}) as any;
      expect(JSON.parse(ask.content[0].text).confirmation_required).toBe('pinned_forget');
      expect(JSON.parse(ask.content[0].text).fact_id).toBe(ID);
    });
  });

  // ── remember `replaces` ────────────────────────────────────────────────────
  test('replaces: the payload id reaches the lookup, a pinned target asks, a missing one writes nothing', async () => {
    sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: claim(true) });
    const seen: string[] = [];
    const deps = {
      lookupFact: async (id: string) => { seen.push(id); return lookup()(id); },
      decryptBlob: unhex,
      loadCandidates: async () => [],
    };
    function lookup() {
      return createForgetLookup({
        owner: OWNER, cache: new RecentWrites(), retry: { totalMs: 0 }, log: () => {},
        fetchForForget: (id) => fetchFactForForget(OWNER, id, RELAY, keyAuth(AUTH)),
      });
    }
    const out = await gateExplicitItem(deps as any, { text: 'drives a red car', embedding: [], force: false, replaces: ID }, undefined, 0.85);
    expect(seen).toEqual([ID]);
    expect(out.kind).toBe('stop');
    expect((out as any).result.confirmation_required).toBe('pinned_replace');

    const missing = await gateExplicitItem(deps as any, { text: 'x', embedding: [], force: false, replaces: 'nope' }, undefined, 0.85);
    expect(missing.kind).toBe('stop');
    expect((missing as any).result.success).toBe(false);
    expect((missing as any).result.error).toMatch(/not found/);
  });

  // ── caches / ledgers ───────────────────────────────────────────────────────
  test('decision log rows written with either form are found for the payload id', () => {
    const row = (existing: string) => JSON.stringify({
      action: 'supersede_existing', existing_claim_id: existing, new_claim_id: 'n',
      winner_components: {}, loser_components: {},
    });
    for (const f of forms(ID)) {
      expect(findDecisionForPin(ID, 'loser', row(f), OWNER)).not.toBeNull();
    }
    expect(findDecisionForPin(ID, 'loser', row(`${OTHER}:${ID}`), OWNER)).toBeNull();
    // An empty legacy row id does not throw and does not match; an older matching row is still found.
    const log = [row(ID), row('')].join('\n');
    expect(() => findDecisionForPin(ID, 'loser', log, OWNER)).not.toThrow();
    expect(findDecisionForPin(ID, 'loser', log, OWNER)).not.toBeNull();
  });

  test('rowsByPayloadId: both forms of one fact return one row, the bare one', () => {
    const rows = rowsByPayloadId(OWNER, [
      { id: `${LOWER}:${ID}`, isActive: true, tag: 'composite' },
      { id: 'b', isActive: true, tag: 'b' },
      { id: ID, isActive: true, tag: 'bare' },
    ]);
    expect(rows.map((r) => [r.id, (r as any).tag])).toEqual([[ID, 'bare'], ['b', 'b']]);
    expect(toPayloadId(OWNER, `${OTHER}:${ID}`)).toBe(`${OTHER}:${ID}`); // total: a foreign prefix stays
  });
});

describe('V1 corner: a composite id written on V1', () => {
  test('both rows come back; the bare row is the fact', async () => {
    const sg = new FakeSubgraph('v1');
    sg.install();
    try {
      sg.add({ payloadId: ID, owner: OWNER, encryptedBlob: 'bb', hashes: ['t'] });
      sg.add({ payloadId: `${LOWER}:${ID}`, owner: OWNER, encryptedBlob: 'cc', hashes: ['t'] });
      const rows = await searchSubgraph(OWNER, ['t'], 10, RELAY, keyAuth(AUTH));
      expect(rows.map((r) => [r.id, r.encryptedBlob])).toEqual([[ID, 'bb']]);
      const r = await lookupFactById(OWNER, ID, RELAY, keyAuth(AUTH));
      expect(r.state === 'active' && r.fact.encryptedBlob).toBe('bb');
    } finally {
      sg.restore();
    }
  });
});

describe('index.ts wiring (it boots a server on import, so checked as source)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  test('forget takes the payload id before its lookup and refuses foreign ids', () => {
    const body = src.slice(src.indexOf('async function handleForgetSubgraph'));
    const own = body.indexOf('ownPayloadIdOrRefusal(');
    expect(own).toBeGreaterThan(-1);
    expect(own).toBeLessThan(body.indexOf('createForgetLookup('));
    expect(body.indexOf('deleted_count: 0, fact_ids: [], error: own.error')).toBeGreaterThan(own);
  });
  test('remember `replaces` takes the payload id before the gate', () => {
    const own = src.indexOf('const own = ownPayloadIdOrRefusal(state.smartAccountAddress, itemReplaces)');
    expect(own).toBeGreaterThan(-1);
    expect(own).toBeLessThan(src.indexOf('replaces: itemReplaces,'));
  });
});
