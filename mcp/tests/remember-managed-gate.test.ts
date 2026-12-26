/**
 * Managed-mode explicit remember: the per-fact gate (core decideWrite), force,
 * `replaces`, and the wiring in index.ts (source-checked: index.ts boots a
 * server on import).
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildV1ClaimBlob } from '../src/claims-helper';
import { CONFIRM_TOKEN_MIN_AGE_MS } from '../src/pii';
import { RecentWrites } from '../src/subgraph/recent-writes';
import { createForgetLookup } from '../src/subgraph/fact-lookup';
import { gateExplicitItem, type ExplicitItemDeps, type ExplicitItem } from '../src/subgraph/explicit-remember';
import type { GateCandidate } from '../src/remember-gate';

const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const THRESHOLD = 0.85;
const NEW_EMB = [1, 0, 0];
const NEAR_EMB = [0.99, 0.1, 0];
const FAR_EMB = [0, 1, 0];

let now = 1_700_000_000_000;
let realNow: () => number;
beforeEach(() => {
  realNow = Date.now;
  Date.now = () => now;
});
afterEach(() => {
  Date.now = realNow;
});

const hex = (s: string) => Buffer.from(s, 'utf-8').toString('hex');
const unhex = (h: string) => Buffer.from(h, 'hex').toString('utf-8');

function blobHex(pinned: boolean): string {
  return hex(buildV1ClaimBlob({
    text: 'User lives in Lisbon', type: 'claim', source: 'user', id: 'old-1',
    ...(pinned ? { pinStatus: 'pinned' as const } : {}),
  }));
}

function cand(id: string, text: string, embedding: number[] | null, pinned = false): GateCandidate {
  return { id, text, embedding, pinned };
}

function item(over: Partial<ExplicitItem> = {}): ExplicitItem {
  return { text: 'User lives in Porto', embedding: NEW_EMB, force: false, ...over };
}

function deps(over: {
  candidates?: GateCandidate[] | Error;
  facts?: Record<string, { isActive?: boolean; encryptedBlob?: string | null }>;
  decryptBlob?: (h: string) => string;
} = {}): ExplicitItemDeps & { logs: string[] } {
  const logs: string[] = [];
  const facts = over.facts ?? {};
  return {
    logs,
    loadCandidates: async () => {
      if (over.candidates instanceof Error) throw over.candidates;
      return over.candidates ?? [];
    },
    lookupFact: createForgetLookup({
      owner: OWNER,
      cache: new RecentWrites(),
      fetchForForget: async (id: string) => facts[id] ?? null,
      retry: { totalMs: 0 },
      log: () => {},
    }),
    decryptBlob: over.decryptBlob ?? unhex,
    log: (l) => logs.push(l),
  };
}

/** Shared with the OpenClaw plugin: tests/parity/fixtures/replace-pinned-v1.json. */
const SHARED = require('../../tests/parity/fixtures/replace-pinned-v1.json');

describe('a confirmed replacement (shared cases)', () => {
  test.each(SHARED.cases as any[])('$name', async (c) => {
    const d = deps({
      candidates: [cand('old', 'User lives in Lisbon', [1, 0.05, 0], c.oldPinned), ...c.others],
      facts: { old: { isActive: true, encryptedBlob: blobHex(c.oldPinned) } },
    });
    const call = (token?: unknown) => gateExplicitItem(
      d, { text: SHARED.text, embedding: SHARED.embedding, force: false, replaces: 'old' }, token, SHARED.threshold,
    );
    let out: any = await call();
    if (c.oldPinned) {
      expect(out.result.action).toBe('confirmation_required');
      now += CONFIRM_TOKEN_MIN_AGE_MS;
      out = await call(out.result.confirm_token);
    }
    if (c.expect.action === 'store') {
      expect(out).toEqual({ kind: 'proceed', replaceId: 'old', ...(c.expect.pinned ? { pinned: true } : {}) });
    } else {
      expect(out.result).toMatchObject({ action: c.expect.action, existing_fact_id: c.expect.existing });
    }
  });
});

describe('managed explicit remember: gate outcomes', () => {
  test('no candidates: proceed (stored)', async () => {
    expect(await gateExplicitItem(deps(), item(), undefined, THRESHOLD)).toEqual({ kind: 'proceed', replaceId: undefined });
  });

  test('unrelated candidate: proceed', async () => {
    const d = deps({ candidates: [cand('x', 'User is vegan', FAR_EMB)] });
    expect((await gateExplicitItem(d, item(), undefined, THRESHOLD)).kind).toBe('proceed');
  });

  test('exact duplicate: already_stored, copy per plan section 10', async () => {
    const d = deps({ candidates: [cand('a', 'user lives in  porto', FAR_EMB)] });
    const out = await gateExplicitItem(d, item(), undefined, THRESHOLD);
    expect(out.kind).toBe('stop');
    const r = (out as { result: Record<string, unknown> }).result;
    expect(r).toMatchObject({
      action: 'already_stored',
      already_stored: true,
      stored: false,
      existing_fact_id: 'a',
      match: 'exact',
      pinned: false,
      reason: 'This memory is already stored. Nothing was written.',
    });
  });

  test('near duplicate: possible_duplicate with the existing fact and the approved reason', async () => {
    const d = deps({ candidates: [cand('old-1', 'User lives in Lisbon', NEAR_EMB)] });
    const out = await gateExplicitItem(d, item(), undefined, THRESHOLD);
    expect(out.kind).toBe('stop');
    const r = (out as { result: Record<string, unknown> }).result;
    expect(r).toMatchObject({
      action: 'possible_duplicate',
      possible_duplicate: true,
      stored: false,
      existing_fact_id: 'old-1',
      existing_text: 'User lives in Lisbon',
      match: 'near_duplicate',
      pinned: false,
    });
    expect(typeof r.similarity).toBe('number');
    expect(r.reason).toBe(
      'A similar memory is already stored; its text is in existing_text. ' +
        'If the new text corrects or updates it, call totalreclaw_remember again with replaces="old-1", then tell the user what you replaced. ' +
        'If it is a separate fact, send this one fact again with force=true. Never use force on a first try. ' +
        'If it says the same thing, do nothing.',
    );
  });

  test('the gate log line carries ids and the similarity, never the fact text', async () => {
    const d = deps({ candidates: [cand('old-1', 'User lives in Lisbon', NEAR_EMB)] });
    await gateExplicitItem(d, item(), undefined, THRESHOLD);
    const line = d.logs.join('\n');
    expect(line).toContain('old-1');
    expect(line).not.toContain('Lisbon');
    expect(line).not.toContain('Porto');
  });

  test('pinned near duplicate: reported as pinned, not changed', async () => {
    const d = deps({ candidates: [cand('pin-1', 'User lives in Lisbon', NEAR_EMB, true)] });
    const out = await gateExplicitItem(d, item(), undefined, THRESHOLD);
    const r = (out as { result: Record<string, unknown> }).result;
    expect(r.pinned).toBe(true);
    expect(String(r.reason)).toContain('pinned and was not changed');
  });

  test('force keeps both facts on a near duplicate', async () => {
    const d = deps({ candidates: [cand('old-1', 'User lives in Lisbon', NEAR_EMB)] });
    expect((await gateExplicitItem(d, item({ force: true }), undefined, THRESHOLD)).kind).toBe('proceed');
  });

  test('force does not bypass an exact duplicate', async () => {
    const d = deps({ candidates: [cand('a', 'User lives in Porto', NEAR_EMB)] });
    const out = await gateExplicitItem(d, item({ force: true }), undefined, THRESHOLD);
    expect((out as { result: Record<string, unknown> }).result.action).toBe('already_stored');
  });

  test('candidate search failure fails open (stores)', async () => {
    const d = deps({ candidates: new Error('subgraph down') });
    expect((await gateExplicitItem(d, item(), undefined, THRESHOLD)).kind).toBe('proceed');
    expect(d.logs.join('\n')).toContain('subgraph down');
  });

  test('batch form: each fact gets its own outcome', async () => {
    const d = deps({ candidates: [cand('old-1', 'User lives in Lisbon', NEAR_EMB), cand('v', 'User is vegan', FAR_EMB)] });
    const outs = await Promise.all([
      gateExplicitItem(d, item(), undefined, THRESHOLD), // near duplicate
      gateExplicitItem(d, item({ text: 'User is vegan', embedding: FAR_EMB }), undefined, THRESHOLD), // exact
      gateExplicitItem(d, item({ text: 'User plays chess', embedding: [0, 0, 1] }), undefined, THRESHOLD), // new
      gateExplicitItem(d, item({ force: true }), undefined, THRESHOLD), // force
    ]);
    expect(outs.map((o) => (o.kind === 'stop' ? o.result.action : 'proceed'))).toEqual([
      'possible_duplicate', 'already_stored', 'proceed', 'proceed',
    ]);
  });

  test('batch form: a pinned replacement waits and says it of itself only, the other fact goes on', async () => {
    const d = deps({ facts: { 'old-1': { isActive: true, encryptedBlob: blobHex(true) } } });
    const [asks, other] = await Promise.all([
      gateExplicitItem(d, item({ replaces: 'old-1' }), undefined, THRESHOLD),
      gateExplicitItem(d, item({ text: 'User plays chess', embedding: [0, 0, 1] }), undefined, THRESHOLD),
    ]);
    expect(other.kind).toBe('proceed');
    expect(asks.kind === 'stop' && asks.result).toMatchObject({
      stored: false,
      message: 'This memory was not stored yet. This memory is pinned. Replace it anyway?',
    });
  });
});

describe('managed explicit remember: replaces', () => {
  test('active fact: proceed with replaceId, even if the new fact is a near duplicate of it', async () => {
    const d = deps({
      facts: { 'old-1': { isActive: true, encryptedBlob: blobHex(false) } },
      candidates: [cand('old-1', 'User lives in Lisbon', NEAR_EMB)],
    });
    const out = await gateExplicitItem(d, item({ replaces: 'old-1' }), undefined, THRESHOLD);
    expect(out).toEqual({ kind: 'proceed', replaceId: 'old-1' });
  });

  test('other near duplicates still stop the write', async () => {
    const d = deps({
      facts: { 'old-1': { isActive: true, encryptedBlob: blobHex(false) } },
      candidates: [
        cand('old-1', 'User lives in Lisbon', NEAR_EMB),
        cand('other', 'User resides in Porto', [0.98, 0.15, 0]),
      ],
    });
    const out = await gateExplicitItem(d, item({ replaces: 'old-1' }), undefined, THRESHOLD);
    expect(out.kind).toBe('stop');
    expect((out as { result: Record<string, unknown> }).result.existing_fact_id).toBe('other');
  });

  test('unknown id, or an id of another owner (the lookup finds nothing): nothing is written', async () => {
    const d = deps({ facts: {}, candidates: [] });
    const out = await gateExplicitItem(d, item({ replaces: 'ghost' }), undefined, THRESHOLD);
    expect(out.kind).toBe('stop');
    const r = (out as { result: Record<string, unknown> }).result;
    expect(r.success).toBe(false);
    expect(r.replaces).toBe('ghost');
    expect(String(r.error)).toContain('not found');
  });

  test('already forgotten or replaced id: nothing is written', async () => {
    const d = deps({ facts: { gone: { isActive: false } } });
    const out = await gateExplicitItem(d, item({ replaces: 'gone' }), undefined, THRESHOLD);
    expect(String((out as { result: Record<string, unknown> }).result.error)).toContain('already forgotten or replaced');
  });

  test('lookup failure: nothing is written', async () => {
    const d = deps();
    d.lookupFact = async () => { throw new Error('relay 500'); };
    const out = await gateExplicitItem(d, item({ replaces: 'x' }), undefined, THRESHOLD);
    const r = (out as { result: Record<string, unknown> }).result;
    expect(r.success).toBe(false);
    expect(String(r.error)).toContain('nothing was written');
  });

  test('pinned target: confirmation_required first, proceed with the token once it is old enough', async () => {
    const d = deps({ facts: { 'pin-1': { isActive: true, encryptedBlob: blobHex(true) } } });
    const first = await gateExplicitItem(d, item({ replaces: 'pin-1' }), undefined, THRESHOLD);
    expect(first.kind).toBe('stop');
    const ask = (first as { result: Record<string, unknown> }).result;
    expect(ask).toMatchObject({
      success: false,
      action: 'confirmation_required',
      confirmation_required: 'pinned_replace',
      replaces: 'pin-1',
    });
    expect(String(ask.next_step)).toContain('totalreclaw_remember');

    now += CONFIRM_TOKEN_MIN_AGE_MS;
    const later = await gateExplicitItem(d, item({ replaces: 'pin-1' }), ask.confirm_token, THRESHOLD);
    expect(later).toEqual({ kind: 'proceed', replaceId: 'pin-1', pinned: true });
  });

  test('the confirm_token is bound to the new text: a token for text A is refused for text B', async () => {
    const d = deps({ facts: { 'pin-1': { isActive: true, encryptedBlob: blobHex(true) } } });
    const first = await gateExplicitItem(d, item({ text: 'User lives in Porto', replaces: 'pin-1' }), undefined, THRESHOLD);
    const token = (first as { result: Record<string, unknown> }).result.confirm_token;
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    const other = await gateExplicitItem(d, item({ text: 'User lives in Madrid', replaces: 'pin-1' }), token, THRESHOLD);
    expect(other.kind).toBe('stop');
    expect((other as { result: Record<string, unknown> }).result.action).toBe('confirmation_required');
  });

  test('unreadable pin state fails closed', async () => {
    const d = deps({
      facts: { 'x-1': { isActive: true, encryptedBlob: 'zz' } },
      decryptBlob: () => { throw new Error('bad blob'); },
    });
    const out = await gateExplicitItem(d, item({ replaces: 'x-1' }), undefined, THRESHOLD);
    expect(out.kind).toBe('stop');
    expect(String((out as { result: Record<string, unknown> }).result.error)).toContain('pinned');
  });
});

describe('index.ts wiring (source-checked)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');
  const body = src.slice(
    src.indexOf('async function handleRememberSubgraph('),
    src.indexOf('async function handleDebriefSubgraph('),
  );

  test('the trajectory poller goes through auto mode (core plan -> judge -> resolve), not the explicit gate', () => {
    expect(src).toMatch(/handleRememberSubgraph\(subgraphState, \{ facts: factsArray \}, \{\s*internalAuto: true,/);
    // A refused allowance reaches the poller as one, so that it waits.
    expect(src).toContain("if (isQuotaExceededError(err)) throw new FactsNotStoredError(facts, { why: 'quota' });");
    expect(body).toContain('const internalAuto = opts.internalAuto === true;');
    expect(body).toContain('if (internalAuto && STORE_DEDUP_ENABLED)');
    expect(body).toContain('decideAutoItem(');
    expect(body).not.toContain('TODO(same-fact judge plan');
    expect(body).not.toContain('dedupAction');
    expect(body).not.toContain('findNearDuplicate');
    expect(body).toContain("queueTombstone(supersedeId, 'mcp_judge')");
    // Counted (and reported as superseded) only when this call did not already queue a tombstone for that id.
    expect(body).toContain('supersedeId && queueTombstone(supersedeId');
    expect(body).toContain("supersededNow ? 'superseded' : 'created'");
    expect(body).not.toContain('effectiveImportance');
  });

  test('the host path (single fact and facts[]) goes through the explicit gate, not dedupAction', () => {
    const hostBranch = body.slice(body.indexOf('if (!internalAuto) {'), body.indexOf('if (internalAuto && STORE_DEDUP_ENABLED)'));
    expect(hostBranch).toContain('gateExplicitItem(');
    expect(hostBranch).not.toContain('dedupAction');
    expect(hostBranch).not.toContain('findNearDuplicate');
  });

  test('replaces: new fact queued first, then the old one is tombstoned with source mcp_replace', () => {
    const factQueued = body.indexOf('pendingPayloads.push(protobuf);');
    const replaceQueued = body.indexOf("queueTombstone(replaceId, 'mcp_replace')");
    expect(factQueued).toBeGreaterThan(0);
    expect(replaceQueued).toBeGreaterThan(factQueued);
  });

  test('a confirmed replacement of a pinned fact is stored pinned, and the answer says so', () => {
    expect(body).toContain("pinStatus: pinnedReplace ? 'pinned' : undefined,");
    expect(body).toContain('r.success && pinned.has(r.fact_id) ? { ...r, pinned: true } : r');
  });

  test('force and replaces are read for the single fact and per item in facts[]', () => {
    expect(body).toContain('replacedIds.add(replaceId)');
    expect(body).toContain('force: normalizeForce(f.force)');
    expect(body).toContain('replaces: normalizeReplaces(f.replaces)');
    expect(body).toContain('force: normalizeForce(input?.force)');
    expect(body).toContain('replaces: normalizeReplaces(input?.replaces)');
  });

  test('the envelope keeps its fields and adds possible_duplicates', () => {
    for (const k of ['dedup_skipped', 'dedup_superseded', 'possible_duplicates', 'replaced', "mode: 'subgraph'"]) {
      expect(body).toContain(k);
    }
  });
});
