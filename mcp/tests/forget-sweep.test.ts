/**
 * #934: complete forget (spec sections 4, 7 and 9) with the real core and fake
 * I/O. "Encryption" is hex of the plaintext; a hex starting "ee" does not
 * decrypt.
 */

import { RelayBusyError } from '../src/subgraph/relay-busy';
import { RpcRequestError, TimeoutError } from 'viem';
import { buildV1ClaimBlob } from '../src/claims-helper';
import { ForgottenList, checkWrite, type ForgottenEntry } from '../src/forget/guard';
import { markUserOpSent, submitOutcome } from '../src/forget/submit-outcome';
import {
  completeForget,
  createSerial,
  type SweepCore,
  type SweepDeps,
  type SweepOutcome,
  type SweepTarget,
  type VaultRow,
} from '../src/forget/sweep';
import { CONFIRM_TOKEN_MIN_AGE_MS } from '../src/pii';
import { RelayReadBlocked } from '../src/subgraph/read-block';
import type { FactPayload } from '../src/subgraph/protobuf';
import { TOMBSTONE_BLOB_HEX } from '../src/subgraph/recent-writes';

const core = require('@totalreclaw/core') as SweepCore;

const ownNotes = require('../../tests/parity/fixtures/forget-own-notes-v1.json') as {
  removed_only: string;
  own_notes: string;
};

const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const SCUBA = 'User wants to get a scuba diving certification';
const CREATED = 1_760_000_000;

const hex = (s: string) => Buffer.from(s, 'utf-8').toString('hex');
const unhex = (h: string) => Buffer.from(h.replace(/^0x/, ''), 'hex').toString('utf-8');

function factBlob(id: string, text: string, extra: Record<string, unknown> = {}): string {
  const blob = JSON.parse(buildV1ClaimBlob({ id, text, type: 'claim', source: 'user' }));
  return JSON.stringify({ ...blob, ...extra });
}

function crystalBlob(id: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    text: 'The user wants to get a scuba diving certification. They also booked a dentist visit in May.',
    type: 'summary',
    source: 'derived',
    scope: 'personal',
    volatility: 'stable',
    importance: 8,
    confidence: 0.9,
    created_at: '2026-01-02T03:04:05.000Z',
    expires_at: '2027-01-02T03:04:05.000Z',
    agent_name: 'John',
    embedding_model_id: 'harrier-640',
    schema_version: '1.0',
    some_future_key: { keep: 'me' },
    metadata: {
      subtype: 'session_crystal',
      session_id: 'sess-1',
      key_outcomes: ['Booked a dentist visit'],
      topics_discussed: ['scuba diving certification', 'dentist'],
    },
    ...over,
  });
}

const row = (id: string, blob: string, over: Partial<VaultRow> = {}): VaultRow => ({
  id,
  encryptedBlob: `0x${hex(blob)}`,
  encryptedEmbedding: null,
  createdAt: String(CREATED),
  timestamp: String(CREATED + 100),
  ...over,
});

interface Fake {
  deps: SweepDeps;
  list: ForgottenList;
  submits: FactPayload[][];
  reads: Array<string | null>;
  rows: VaultRow[];
  recent: VaultRow[];
  pending: VaultRow[];
  marked: Set<string>;
  /** Pending rows whose UserOp has not left yet. */
  unsent: Set<string>;
  blocked: Set<string>;
  removed: Set<string>;
  logs: string[];
}

function fake(
  rows: VaultRow[],
  over: Partial<SweepDeps> & { results?: Array<'ok' | 'reverted' | Error>; pages?: number } = {},
): Fake {
  const results = [...(over.results ?? [])];
  let n = 0;
  const f: Fake = {
    list: new ForgottenList(),
    submits: [],
    reads: [],
    rows,
    recent: [],
    pending: [],
    marked: new Set(),
    unsent: new Set(),
    blocked: new Set(),
    removed: new Set(),
    logs: [],
    deps: null as unknown as SweepDeps,
  };
  f.deps = {
    owner: OWNER,
    core,
    list: f.list,
    crypto: {
      decryptBlob: (h) => {
        if (h.replace(/^0x/, '').startsWith('ee')) throw new Error('decrypt failed');
        return unhex(h);
      },
      decryptEmbedding: (h) => JSON.parse(unhex(h)) as number[],
      encryptBlob: (p) => hex(p),
      encryptEmbedding: (e) => hex(JSON.stringify(e)),
      embed: async (text) => [text.length, 1],
      tags: (text, embedding) => [
        ...text.toLowerCase().split(/\W+/).filter(Boolean).map((w) => `w:${w}`),
        ...(embedding ? [`lsh:${embedding[0]}`] : []),
      ],
      fingerprint: (text) => `fp:${text}`,
      cosine: (a, b) => (a[0] === b[0] ? 1 : 0),
      newId: () => `new-${++n}`,
    },
    readPage: async (after, size) => {
      f.reads.push(after);
      const sorted = [...f.rows].sort((a, b) => (a.id < b.id ? -1 : 1));
      return sorted.filter((r) => after === null || r.id > after).slice(0, size);
    },
    recentRows: () => f.recent,
    removedElsewhere: async () => false,
    pendingRows: () => f.pending,
    block: (ids) => {
      const out = new Set(ids.filter((id) => f.unsent.has(id)));
      out.forEach((id) => f.blocked.add(id));
      f.pending = f.pending.filter((r) => !out.has(r.id));
      return out;
    },
    markRemoving: (ids) => {
      ids.forEach((id) => f.marked.add(id));
      return () => ids.forEach((id) => f.marked.delete(id));
    },
    isRemoved: (id) => f.removed.has(id),
    submit: async (payloads) => {
      f.submits.push(payloads);
      const next = results.shift() ?? 'ok';
      if (next instanceof Error) throw next;
      return { success: next === 'ok', txHash: '0xabc' };
    },
    submitOutcome,
    isQuotaError: (e) => String(e).includes('quota_exceeded'),
    log: (line) => f.logs.push(line),
    ...over,
  };
  return f;
}

async function forget(f: Fake, target: Partial<SweepTarget> & { id: string }): Promise<SweepOutcome> {
  const source = [...f.rows, ...f.recent].find((r) => r.id === target.id);
  const res = await completeForget(f.deps, {
    active: true,
    encryptedBlob: source?.encryptedBlob ?? null,
    ...target,
  });
  if ('response' in res) throw new Error(`stopped: ${res.response.content[0].text}`);
  return res;
}

const tombstoned = (batch: FactPayload[]) => batch.filter((p) => p.encryptedBlob === TOMBSTONE_BLOB_HEX).map((p) => p.id);
const written = (batch: FactPayload[]) => batch.filter((p) => p.encryptedBlob !== TOMBSTONE_BLOB_HEX);

const rpcError = () =>
  new RpcRequestError({ body: {}, url: 'http://bundler', error: { code: -32500, message: 'AA validation failed' } });

const vault = () => [
  row('a-target', factBlob('a-target', SCUBA)),
  row('b-copy', factBlob('b-copy', SCUBA)),
  row('c-other', factBlob('c-other', 'User drinks oat milk')),
  row('d-crystal', crystalBlob('d-crystal'), { encryptedEmbedding: hex('[5,1]') }),
];

describe('reading the vault', () => {
  test('a page that fails changes nothing, with retry_after from the relay', async () => {
    const err = new RelayReadBlocked('rate_limited', 429, { retryAfterS: 120, message: 'paused' });
    const f = fake(vault(), { readPage: async () => { throw err; } });
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: false, complete: false, reason: 'reads_unavailable', retry_after: 120, writes_used: 0 });
    expect(out.user_note).toBe('Nothing was removed.');
    expect(f.submits).toEqual([]);
    expect(f.list.size).toBe(0);
  });

  test('pages of 1,000 by id_gt; a failing second page changes nothing', async () => {
    const many = Array.from({ length: 1000 }, (_, i) =>
      row(`r${String(i).padStart(4, '0')}`, factBlob(`r${i}`, `User likes item number ${i}`)));
    many.push(row('z-target', factBlob('z-target', SCUBA)));
    const ok = fake(many);
    const out = await forget(ok, { id: 'z-target' });
    expect(ok.reads).toEqual([null, 'r0999']);
    expect(out.complete).toBe(true);

    let calls = 0;
    const bad = fake(many, {
      readPage: async () => {
        if (++calls >= 2) throw new Error('GraphQL error');
        return many.slice(0, 1000);
      },
    });
    const failed = await forget(bad, { id: 'z-target' });
    expect(failed).toMatchObject({ deleted: false, reason: 'reads_unavailable' });
    expect(bad.submits).toEqual([]);
  });

  test('a page that fails is read once more with 100 rows', async () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      row(`r${String(i).padStart(4, '0')}`, factBlob(`r${i}`, `User likes item number ${i}`)));
    many.push(row('z-target', factBlob('z-target', SCUBA)));
    const sizes: number[] = [];
    const f = fake(many);
    const read = f.deps.readPage;
    f.deps.readPage = async (after, size) => {
      sizes.push(size);
      if (size === 1000) throw new Error('gateway timeout');
      return read(after, size);
    };
    const out = await forget(f, { id: 'z-target' });
    expect(sizes).toEqual([1000, 100, 100]);
    expect(out).toMatchObject({ deleted: true, complete: true });
  });

  test('tombstone stubs are skipped, not counted as unreadable', async () => {
    const f = fake([
      row('a-target', factBlob('a-target', SCUBA)),
      { id: 's1', encryptedBlob: '0x00' },
      { id: 's2', encryptedBlob: '0x' },
      { id: 's3', encryptedBlob: `0x${TOMBSTONE_BLOB_HEX}` },
    ]);
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ unreadable: 0, complete: true });
  });

  test('a row that cannot be decrypted is counted and the forget is not complete', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA)), { id: 'u1', encryptedBlob: '0xeeff' }]);
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable', unreadable: 1 });
    expect(out.user_note).toContain('some memories could not be checked');
  });
});

describe('the sweep', () => {
  test('target, exact copy and Crystal change in one batch; complete', async () => {
    const f = fake(vault());
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(1);
    expect(tombstoned(f.submits[0]).sort()).toEqual(['a-target', 'b-copy', 'd-crystal']);
    expect(written(f.submits[0])).toHaveLength(1);
    expect(f.submits[0][0].id).toBe('a-target');
    expect(out).toMatchObject({
      deleted: true,
      complete: true,
      also_removed: ['b-copy'],
      writes_used: 4,
      remaining: [],
      remaining_count: 0,
      unreadable: 0,
      tx_hash: '0xabc',
    });
    expect(out.reason).toBeUndefined();
    expect(out.rewritten).toEqual([{ id: 'd-crystal', new_id: 'new-1', dropped: expect.any(Array) }]);
    expect(out.rewritten[0].dropped.join(' ')).toContain('scuba');
    expect(out.next_step).toContain('These sentences were removed from session summaries.');
    expect(out.next_step).toContain(`${ownNotes.removed_only} ${ownNotes.own_notes}`);
    expect(out.user_note).toContain('Removed from your memories.');
    expect(out.user_note).toContain('public blockchain');
    expect(f.list.get('a-target')?.text).toBe(SCUBA);
    expect(f.logs.join('\n')).not.toContain('scuba');
  });

  test('a cleaned Crystal keeps every field; only id, superseded_by and the hit parts change', async () => {
    const f = fake(vault());
    await forget(f, { id: 'a-target' });
    const [payload] = written(f.submits[0]);
    const before = JSON.parse(crystalBlob('d-crystal'));
    const after = JSON.parse(unhex(payload.encryptedBlob));
    expect(after).toEqual({
      ...before,
      id: 'new-1',
      superseded_by: 'd-crystal',
      text: 'They also booked a dentist visit in May.',
      metadata: { ...before.metadata, topics_discussed: ['dentist'] },
    });
    expect(payload.id).toBe('new-1');
    // The public timestamp is the old row's createdAt, not the blob's date.
    expect(payload.timestamp).toBe(new Date(CREATED * 1000).toISOString());
    expect(payload.contentFp).toBe(`fp:${after.text}`);
    expect(payload.blindIndices).toContain('w:dentist');
    expect(payload.blindIndices).not.toContain('w:scuba');
    expect(payload.blindIndices).toContain(`lsh:${after.text.length}`);
    expect(payload.encryptedEmbedding).toBe(hex(JSON.stringify([after.text.length, 1])));
    expect(payload.decayScore).toBe(1);
  });

  test('a Crystal without an embedding gets none', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA)), row('d-crystal', crystalBlob('d-crystal'))]);
    await forget(f, { id: 'a-target' });
    const [payload] = written(f.submits[0]);
    expect(payload.encryptedEmbedding).toBeUndefined();
    expect(payload.blindIndices.some((i) => i.startsWith('lsh:'))).toBe(false);
  });

  test('a fact that also says something else stays in remaining; a second forget finishes', async () => {
    const mixed = factBlob('m-mixed', 'User wants to get a scuba diving certification, learn sailing and visit Peru');
    const f = fake([row('a-target', factBlob('a-target', SCUBA)), row('m-mixed', mixed)]);
    const first = await forget(f, { id: 'a-target' });
    expect(first).toMatchObject({ deleted: true, complete: false, reason: 'remaining', remaining_count: 1 });
    expect(first.remaining).toEqual([{ id: 'm-mixed', text: JSON.parse(mixed).text, kind: 'fact', pinned: false }]);
    expect(first.next_step).toContain('Forget the same id again');

    // The agent saved the fact again without the forgotten part.
    f.rows = [row('n-new', factBlob('n-new', 'User wants to learn sailing and visit Peru'))];
    f.removed = new Set(['a-target', 'm-mixed']);
    f.submits.length = 0;
    const second = await forget(f, { id: 'a-target', active: false });
    expect(second).toMatchObject({ deleted: true, complete: true, writes_used: 0 });
    expect(f.submits).toEqual([]);
  });

  test('remaining shows at most 20 rows and counts all', async () => {
    const rows = [row('a-target', factBlob('a-target', SCUBA))];
    for (let i = 10; i < 35; i++) {
      rows.push(row(`m${i}`, factBlob(`m${i}`, `User wants to get a scuba diving certification before trip ${i} to Peru`)));
    }
    const out = await forget(fake(rows), { id: 'a-target' });
    expect(out.remaining).toHaveLength(20);
    expect(out.remaining_count).toBe(25);
  });

  test('a row this process wrote but the subgraph does not list is swept; a removed one is not', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA)), row('g-gone', factBlob('g-gone', SCUBA))]);
    f.recent = [row('r-recent', factBlob('r-recent', SCUBA), { createdAt: undefined })];
    f.removed = new Set(['g-gone']);
    const out = await forget(f, { id: 'a-target' });
    expect(out.also_removed).toEqual(['r-recent']);
  });

  test('a fact retyped while the forget runs does not give complete', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      const res = await submit(payloads);
      f.recent = [row('t-retyped', factBlob('t-retyped', SCUBA))];
      return res;
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'remaining' });
    expect(out.remaining.map((r) => r.id)).toEqual(['t-retyped']);
  });

  test('a summary target removes it and the digest only, with no ledger entry', async () => {
    const f = fake([
      ...vault(),
      row('e-digest', JSON.stringify({ c: 'dig', t: 'digest', d: {} })),
    ]);
    const out = await forget(f, { id: 'd-crystal' });
    expect(tombstoned(f.submits[0])).toEqual(['d-crystal', 'e-digest']);
    expect(written(f.submits[0])).toEqual([]);
    expect(out).toMatchObject({ deleted: true, complete: true, also_removed: ['e-digest'] });
    expect(out.next_step).toContain('Only this summary was removed.');
    expect(f.list.size).toBe(0);
  });

  test('a target without text is removed alone and is not complete', async () => {
    const f = fake([row('a-target', JSON.stringify({ id: 'a-target', type: 'claim' })), row('b-copy', factBlob('b-copy', SCUBA))]);
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable' });
  });

  test.each([
    ['cannot be decrypted', '0xeeff'],
    ['has no blob', null],
    ['is a stub', '0x00'],
  ])('an active target that %s: nothing changes', async (_name, blob) => {
    const f = fake([row('b-copy', factBlob('b-copy', SCUBA))]);
    if (blob) f.rows.push({ id: 'a-target', encryptedBlob: blob });
    const out = await forget(f, { id: 'a-target', encryptedBlob: blob });
    expect(out).toMatchObject({ deleted: false, complete: false, reason: 'unreadable', writes_used: 0 });
    expect(out.user_note).toBe('This memory cannot be read here and was not removed.');
    expect(out.next_step).not.toContain(ownNotes.own_notes);
    expect(f.submits).toEqual([]);
    expect(f.list.size).toBe(0);
  });

  test('a core error stops the sweep: the target goes alone, not complete', async () => {
    const broken = { ...core, planForgetSweep: () => { throw new Error('bad rows'); } } as SweepCore;
    const f = fake(vault(), { core: broken });
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable' });
  });
});

describe('writes that run beside the forget (#934)', () => {
  test('the ids are marked while the batch is sent, and released after', async () => {
    const f = fake(vault());
    let during: string[] = [];
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      during = [...f.marked].sort();
      return submit(payloads);
    };
    await forget(f, { id: 'a-target' });
    expect(during).toEqual(['a-target', 'b-copy', 'd-crystal']);
    expect(f.marked.size).toBe(0);
  });

  test.each([
    ['refused', rpcError() as Error],
    ['unknown', new Error('socket hang up')],
  ])('the marks are released when the batch is %s', async (_name, err) => {
    const f = fake(vault(), { results: [err, err] });
    await forget(f, { id: 'a-target' });
    expect(f.marked.size).toBe(0);
  });

  test('a write of unknown fate is swept, and never proves complete', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.pending = [row('u-maybe', factBlob('u-maybe', SCUBA))];
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0]).sort()).toEqual(['a-target', 'u-maybe']);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_unknown' });
    expect(out.remaining.map((r) => r.id)).toEqual(['u-maybe']);
    expect(out.user_note).toContain('could not confirm');
  });

  test('a write that has not left yet is stopped, not swept and not listed', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.pending = [row('u-queued', factBlob('u-queued', SCUBA))];
    f.unsent = new Set(['u-queued']);
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect([...f.blocked]).toEqual(['u-queued']);
    expect(out).toMatchObject({ deleted: true, complete: true, remaining_count: 0 });
  });

  test('a reworded rewrite of a removed row that has left is listed', async () => {
    const f = fake(vault());
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      f.pending = [row('t-retype', factBlob('t-retype', 'Diving course booked', { superseded_by: 'b-copy' }))];
      return submit(payloads);
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out.remaining.map((r) => r.id)).toEqual(['t-retype']);
    expect(out).toMatchObject({ complete: false, reason: 'write_unknown' });
  });

  test('a write that starts during the batch is listed', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      f.pending = [row('t-running', factBlob('t-running', SCUBA))];
      return submit(payloads);
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out.remaining.map((r) => r.id)).toEqual(['t-running']);
    expect(out.complete).toBe(false);
  });

  test('a pinned write that lands during the batch is listed as pinned', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      const res = await submit(payloads);
      f.recent = [row('t-pin', factBlob('t-pin', SCUBA, { pin_status: 'pinned' }))];
      return res;
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out.remaining).toEqual([expect.objectContaining({ id: 't-pin', pinned: true })]);
  });

  test('a copy of a removed row is listed, also when the word rules miss it', async () => {
    const blind = { ...core, rowsHits: () => '[]', checkForgottenWrite: () => 'null' } as SweepCore;
    const f = fake(vault(), { core: blind });
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      const res = await submit(payloads);
      f.recent = [row('t-copy', factBlob('t-copy', SCUBA))];
      return res;
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out.remaining.map((r) => r.id)).toEqual(['t-copy']);
  });
});

describe('gaps found in the Hermes audit (#986)', () => {
  const stopped = async (f: Fake, target: SweepTarget) => {
    const res = await completeForget(f.deps, target);
    if (!('response' in res)) throw new Error('expected a stop');
    return JSON.parse(res.response.content[0].text);
  };

  test.each([
    ['not listed by the vault', () => fake([])],
    ['replaced a moment ago by this process', () => {
      const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
      f.removed = new Set(['a-target']);
      return f;
    }],
  ])('a target %s is "Memory not found", never complete', async (_name, make) => {
    const f = make();
    const body = await stopped(f, { id: 'a-target', active: true, encryptedBlob: `0x${hex(factBlob('a-target', SCUBA))}` });
    expect(body).toMatchObject({ deleted: false, error: 'Memory not found' });
    expect(body.complete).toBeUndefined();
    expect(f.submits).toEqual([]);
    expect(f.list.size).toBe(0);
  });

  test('a repeat writes no second cleaned summary; the old one is only removed', async () => {
    const successor = crystalBlob('n-clean', {
      superseded_by: 'd-crystal',
      text: 'They also booked a dentist visit in May.',
      metadata: { subtype: 'session_crystal', session_id: 'sess-1', topics_discussed: ['dentist'] },
    });
    const f = fake([...vault(), row('n-clean', successor)]);
    const out = await forget(f, { id: 'a-target' });
    expect(written(f.submits[0])).toEqual([]);
    expect(tombstoned(f.submits[0])).toContain('d-crystal');
    expect(out.rewritten).toEqual([expect.objectContaining({ id: 'd-crystal', new_id: 'n-clean' })]);
    expect(out.complete).toBe(true);
  });

  // Its session matches, so only "not sent yet" keeps it from being the copy.
  test('a summary that still waits is never taken as the cleaned copy', async () => {
    const f = fake(vault());
    f.pending = [
      row('n-wait', crystalBlob('n-wait', {
        superseded_by: 'd-crystal',
        text: 'They also booked a dentist visit in May.',
        metadata: { subtype: 'session_crystal', session_id: 'sess-1', topics_discussed: ['dentist'] },
      })),
    ];
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0])).not.toContain('d-crystal');
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_unknown' });
  });

  const maybeStored = () =>
    row('n-maybe', crystalBlob('n-maybe', {
      superseded_by: 'd-crystal',
      text: 'They also booked a dentist visit in May.',
      metadata: { subtype: 'session_crystal', topics_discussed: ['dentist'] },
    }));

  test('a cleaned summary of unknown fate: none is written again, the old one stays in remaining', async () => {
    const f = fake(vault());
    f.pending = [maybeStored()];
    const out = await forget(f, { id: 'a-target' });
    expect(written(f.submits[0])).toEqual([]);
    expect(tombstoned(f.submits[0])).not.toContain('d-crystal');
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_unknown' });
    expect(out.remaining.map((r) => r.id)).toEqual(['d-crystal']);
  });

  test('an earlier cleaned summary that never left is stopped, and a new one is written', async () => {
    const f = fake(vault());
    f.pending = [maybeStored()];
    f.unsent = new Set(['n-maybe']);
    const out = await forget(f, { id: 'a-target' });
    expect([...f.blocked]).toEqual(['n-maybe']);
    expect(written(f.submits[0]).map((p) => p.id)).toEqual(['new-1']);
    expect(out).toMatchObject({ complete: true });
  });

  test('a summary target with a copy under way is not complete', async () => {
    const f = fake(vault());
    f.pending = [maybeStored()];
    const out = await forget(f, { id: 'd-crystal' });
    expect(tombstoned(f.submits[0])).toEqual(['d-crystal']);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_unknown' });
    expect(out.remaining.map((r) => r.id)).toEqual(['n-maybe']);
  });

  test('a summary target with a copy that has not left: it is stopped', async () => {
    const f = fake(vault());
    f.pending = [maybeStored()];
    f.unsent = new Set(['n-maybe']);
    const out = await forget(f, { id: 'd-crystal' });
    expect([...f.blocked]).toEqual(['n-maybe']);
    expect(out).toMatchObject({ deleted: true, complete: true, remaining_count: 0 });
  });

  test('more than 14 digests: one batch of 15 calls, the rest remains', async () => {
    const digests = Array.from({ length: 20 }, (_v, i) =>
      row(`z-digest-${String(i).padStart(2, '0')}`, factBlob(`g${i}`, 'digest', { type: 'digest' })),
    );
    const f = fake([row('d-crystal', crystalBlob('d-crystal')), ...digests], {
      core: { ...core, rowKind: (b: string) => (b.includes('"digest"') ? 'digest' : core.rowKind(b)) } as SweepCore,
    });
    const out = await forget(f, { id: 'd-crystal' });
    expect(f.submits[0]).toHaveLength(15);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'remaining', remaining_count: 6 });
  });

  test('a target this process forgot before and the vault no longer lists goes on, with no lone tombstone', async () => {
    const f = fake([row('b-copy', factBlob('b-copy', SCUBA))]);
    f.list.add({ id: 'a-target', text: SCUBA });
    const out = await forget(f, { id: 'a-target', encryptedBlob: `0x${hex(factBlob('a-target', SCUBA))}` });
    expect(tombstoned(f.submits[0])).toEqual(['b-copy']);
    expect(out).toMatchObject({ deleted: true, complete: true });
  });

  test('every rewrite gets a new random id, never one derived from the old', async () => {
    const f = fake(vault());
    await forget(f, { id: 'a-target' });
    expect(written(f.submits[0]).map((p) => p.id)).toEqual(['new-1']);
  });

  const ownSummary = () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.recent = [row('d-crystal', crystalBlob('d-crystal'))];
    return f;
  };

  test('an own write that was deleted on another device is not written again', async () => {
    const f = ownSummary();
    const asked: string[] = [];
    f.deps.removedElsewhere = async (id) => { asked.push(id); return true; };
    const out = await forget(f, { id: 'a-target' });
    expect(asked).toEqual(['d-crystal']);
    expect(written(f.submits[0])).toEqual([]);
    expect(out).toMatchObject({ complete: true, rewritten: [] });
  });

  test('when that cannot be asked, nothing is written for it and it remains', async () => {
    const f = ownSummary();
    f.deps.removedElsewhere = async () => { throw new Error('read failed'); };
    const out = await forget(f, { id: 'a-target' });
    expect(written(f.submits[0])).toEqual([]);
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(out.complete).toBe(false);
    expect(out.remaining.map((r) => r.id)).toEqual(['d-crystal']);
  });

  test('one forget at a time, also after one that threw', async () => {
    const serial = createSerial();
    const events: string[] = [];
    let release!: () => void;
    const first = serial(async () => {
      events.push('a starts');
      await new Promise<void>((r) => { release = r; });
      events.push('a ends');
      throw new Error('boom');
    });
    const second = serial(async () => { events.push('b starts'); return 2; });
    await new Promise((r) => setImmediate(r));
    expect(events).toEqual(['a starts']);
    release();
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe(2);
    expect(events).toEqual(['a starts', 'a ends', 'b starts']);
  });
});

describe('findings of the two reviews of #990', () => {
  test('the target is marked before the first read, until the forget is done', async () => {
    const f = fake(vault());
    let atRead: string[] = [];
    const read = f.deps.readPage;
    f.deps.readPage = async (after, size) => {
      atRead = [...f.marked];
      return read(after, size);
    };
    await forget(f, { id: 'a-target' });
    expect(atRead).toEqual(['a-target']);
    expect(f.marked.size).toBe(0);
  });

  test('a write under way during the read that lands afterwards is not gone', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    const landing = row('u-land', factBlob('u-land', SCUBA));
    f.pending = [landing];
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      const res = await submit(payloads);
      f.pending = [];
      f.recent = [landing];
      return res;
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ complete: false, reason: 'write_unknown' });
    expect(out.remaining.map((r) => r.id)).toEqual(['u-land']);
  });

  test('a row the vault lists is not hidden by our own removal record while its write is under way', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.pending = [row('a-target', factBlob('a-target', SCUBA))];
    // isRemoved answers for certain removals only.
    f.removed = new Set();
    const out = await forget(f, { id: 'a-target' });
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(out.deleted).toBe(true);
  });

  test('a summary of unknown fate is never rewritten', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.pending = [row('d-crystal', crystalBlob('d-crystal'))];
    const out = await forget(f, { id: 'a-target' });
    expect(written(f.submits[0])).toEqual([]);
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(out).toMatchObject({ complete: false, reason: 'write_unknown' });
    expect(out.remaining.map((r) => r.id)).toEqual(['d-crystal']);
  });

  const successor = (over: Record<string, unknown> = {}) =>
    crystalBlob('n-clean', {
      superseded_by: 'd-crystal',
      text: 'They also booked a dentist visit in May.',
      metadata: { subtype: 'session_crystal', session_id: 'sess-1', topics_discussed: ['dentist'] },
      ...over,
    });

  test.each([
    ['of another session', successor({ metadata: { subtype: 'session_crystal', session_id: 'sess-2' } })],
    ['that this plan removes', successor({ text: 'The user wants to get a scuba diving certification.' })],
  ])('a row naming the summary %s is not its cleaned copy', async (_name, blob) => {
    const f = fake([...vault(), row('n-clean', blob)]);
    await forget(f, { id: 'a-target' });
    expect(written(f.submits[0]).map((p) => p.id)).toContain('new-1');
  });

  test('an old id in the two-part form is still the same summary', async () => {
    const f = fake([...vault(), row('n-clean', successor({ superseded_by: `${OWNER}:d-crystal` }))]);
    await forget(f, { id: 'a-target' });
    expect(written(f.submits[0])).toEqual([]);
  });

  test('a cleaned summary is cleaned against every entry of the list', async () => {
    const f = fake(vault());
    f.list.add({ id: 'earlier', text: 'User booked a dentist visit' });
    await forget(f, { id: 'a-target' });
    const rewritten = written(f.submits[0]);
    for (const p of rewritten) expect(unhex(p.encryptedBlob)).not.toMatch(/dentist|scuba/);
    expect(tombstoned(f.submits[0])).toContain('d-crystal');
  });

  test('summary target: a copy that already finished is listed', async () => {
    const f = fake(vault());
    f.recent = [row('n-clean', successor())];
    const out = await forget(f, { id: 'd-crystal' });
    expect(out).toMatchObject({ complete: false, reason: 'remaining' });
    expect(out.remaining.map((r) => r.id)).toEqual(['n-clean']);
  });

  test('summary target: unreadable rows are reported', async () => {
    const f = fake([row('d-crystal', crystalBlob('d-crystal')), { id: 'z-bad', encryptedBlob: '0xeeff' }]);
    const out = await forget(f, { id: 'd-crystal' });
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable', unreadable: 1 });
  });

  test('summary target refused: the target alone, once; what stays is listed', async () => {
    const digest = row('z-dig', JSON.stringify({ t: 'Digest', c: 'dig', cf: 1, i: 5, sa: 'x', ea: 'y' }));
    const core2 = { ...core, rowKind: (b: string) => (b.includes('"dig"') ? 'digest' : core.rowKind(b)) } as SweepCore;
    const f = fake([row('d-crystal', crystalBlob('d-crystal')), digest], { core: core2, results: ['reverted', 'ok'] });
    const out = await forget(f, { id: 'd-crystal' });
    expect(f.submits.map((b) => b.map((p) => p.id))).toEqual([['d-crystal', 'z-dig'], ['d-crystal']]);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_failed' });
    expect(out.remaining.map((r) => r.id)).toEqual(['z-dig']);
  });

  test('a core error after the send does not turn into "nothing deleted"', async () => {
    let sent = false;
    const late = {
      ...core,
      rowsHits: (rows: string, entries: string) => {
        if (sent) throw new Error('bad input: secret words');
        return core.rowsHits(rows, entries);
      },
    } as SweepCore;
    const f = fake([row('a-target', factBlob('a-target', SCUBA))], { core: late });
    const submit = f.deps.submit;
    f.deps.submit = async (payloads) => {
      sent = true;
      f.recent = [row('t-new', factBlob('t-new', 'User likes tea'))];
      return submit(payloads);
    };
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable' });
    expect(f.logs.join('\n')).not.toContain('secret');
  });

  test('a core error in the answer text after the send keeps deleted: true', async () => {
    const broken = () => {
      throw new Error('bad input: secret words');
    };
    const f = fake(vault(), { core: { ...core, forgetUserNote: broken, forgetNextStep: broken } as SweepCore });
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'unreadable' });
    expect(out.user_note).toContain('Removed');
    expect(out.next_step).toContain('user_note');
  });

  test('a core error before the send changes nothing and quotes nothing', async () => {
    const broken = {
      ...core,
      rowKind: () => {
        throw new Error('invalid JSON near: secret words');
      },
    } as SweepCore;
    const f = fake([row('a-target', factBlob('a-target', SCUBA))], { core: broken });
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: false, reason: 'unreadable' });
    expect(f.submits).toEqual([]);
    expect(f.logs.join('\n')).not.toContain('secret');
  });

  test('a page cursor that does not move stops the read', async () => {
    const page = Array.from({ length: 1000 }, (_v, i) => row(`r-${String(i).padStart(4, '0')}`, factBlob(`r${i}`, `User likes ${i}`)));
    let reads = 0;
    const f = fake([], {
      readPage: async () => {
        if (++reads > 3) throw new Error('loop');
        return page;
      },
    });
    const out = await forget(f, { id: 'a-target', encryptedBlob: `0x${hex(factBlob('a-target', SCUBA))}` });
    expect(out).toMatchObject({ deleted: false, reason: 'reads_unavailable' });
    expect(reads).toBe(2);
  });

  test('a pinned target is asked about before the vault is read', async () => {
    const pinned = factBlob('a-target', SCUBA, { pin_status: 'pinned' });
    const f = fake([row('a-target', pinned)]);
    const res = await completeForget(f.deps, { id: 'a-target', active: true, encryptedBlob: `0x${hex(pinned)}` });
    expect('response' in res).toBe(true);
    expect(JSON.stringify(res)).not.toContain(ownNotes.own_notes);
    expect(f.reads).toEqual([]);
  });

  test('a listed row says whether it is pinned', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))]);
    f.pending = [row('u-pin', factBlob('u-pin', SCUBA, { pin_status: 'pinned' }))];
    const out = await forget(f, { id: 'a-target' });
    expect(out.remaining).toEqual([expect.objectContaining({ id: 'u-pin', pinned: true })]);
  });

  test('a target from a recent write gets an embedding for the list', async () => {
    const f = fake([]);
    f.recent = [row('a-target', factBlob('a-target', SCUBA))];
    await forget(f, { id: 'a-target' });
    expect(f.list.get('a-target')?.embedding).toEqual([SCUBA.length, 1]);
  });
});

describe('the pinned target', () => {
  test('asks first, changes nothing, then proceeds with the token', async () => {
    let now = 1_700_000_000_000;
    const real = Date.now;
    Date.now = () => now;
    try {
      const f = fake([row('a-target', factBlob('a-target', SCUBA, { pin_status: 'pinned' }))]);
      const target = { id: 'a-target', active: true, encryptedBlob: f.rows[0].encryptedBlob };
      const first = await completeForget(f.deps, target);
      if (!('response' in first)) throw new Error('expected a confirmation');
      const body = JSON.parse(first.response.content[0].text);
      expect(body).toMatchObject({ deleted_count: 0, confirmation_required: 'pinned_forget' });
      expect(f.submits).toEqual([]);
      expect(f.list.size).toBe(0);

      now += CONFIRM_TOKEN_MIN_AGE_MS;
      const second = await completeForget(f.deps, { ...target, confirmToken: body.confirm_token });
      expect(second).toMatchObject({ deleted: true, complete: true, was_pinned: true });
    } finally {
      Date.now = real;
    }
  });
});

describe('a batch that is not written', () => {
  const full = ['a-target', 'b-copy', 'd-crystal'];

  test.each([
    ['refused with -32500', rpcError()],
    ['reverted', 'reverted' as const],
  ])('%s: the target alone, once; the rest remains', async (_name, result) => {
    const f = fake(vault(), { results: [result] });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(2);
    expect(tombstoned(f.submits[0]).sort()).toEqual(full);
    expect(f.submits[1].map((p) => p.id)).toEqual(['a-target']);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'write_failed', writes_used: 1 });
    expect(out.remaining.map((r) => r.id).sort()).toEqual(['b-copy', 'd-crystal']);
    expect(out.also_removed).toEqual([]);
    expect(out.rewritten).toEqual([]);
    // rc.2: "still mention it"; later cores: "may also mention it".
    expect(out.user_note).toMatch(/some other memories .*mention it/);
  });

  test('a busy service: one send, retry_after, the target stays', async () => {
    const busy = new RelayBusyError(3600, 'http://relay.invalid');
    const f = fake(vault(), { results: [busy] });
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: false, reason: 'write_failed', retry_after: 3600 });
    expect(f.submits).toHaveLength(1);
    expect(f.list.size).toBe(0);
  });

  test('a 503 on the send: unknown, with when to look again', async () => {
    const busy = markUserOpSent(new RelayBusyError(600, 'http://relay.invalid', 503)) as Error;
    const f = fake(vault(), { results: [busy] });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(1);
    expect(out).toMatchObject({ deleted: false, reason: 'write_unknown', retry_after: 600 });
  });

  test('refused, then busy for the target alone: retry_after is kept', async () => {
    const f = fake(vault(), { results: [rpcError(), new RelayBusyError(600, 'http://relay.invalid')] });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(2);
    expect(out).toMatchObject({ deleted: false, reason: 'write_failed', retry_after: 600 });
  });

  const summaryAndDigest = () => [
    row('d-crystal', crystalBlob('d-crystal')),
    row('e-digest', JSON.stringify({ c: 'dig', t: 'digest', d: {} })),
  ];
  const later = () => new RelayBusyError(600, 'http://relay.invalid');

  test.each<[string, () => Error[], string]>([
    ['busy at once', () => [later()], 'write_failed'],
    ['refused, then busy for the target alone', () => [rpcError(), later()], 'write_failed'],
    ['not confirmed', () => [markUserOpSent(later()) as Error], 'write_unknown'],
  ])('a summary target, removed alone, %s: retry_after', async (_name, results, reason) => {
    const f = fake(summaryAndDigest(), { results: results() });
    const out = await forget(f, { id: 'd-crystal' });
    expect(out).toMatchObject({ deleted: false, reason, retry_after: 600 });
  });

  test('refused for the allowance: reason quota, also when the target alone is refused', async () => {
    const quota = () => new Error('relay: quota_exceeded');
    const f = fake(vault(), { results: [quota(), quota()], submitOutcome: () => 'refused' });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(2);
    expect(out).toMatchObject({ deleted: false, complete: false, reason: 'quota', writes_used: 0 });
    expect(out.user_note).toBe('Nothing was removed.');
    // Listed by this call, so taken off again.
    expect(f.list.size).toBe(0);
  });

  test('an entry listed by an earlier forget stays', async () => {
    const f = fake(vault(), { results: [rpcError(), rpcError()] });
    f.list.add({ id: 'a-target', text: SCUBA });
    await forget(f, { id: 'a-target' });
    expect(f.list.size).toBe(1);
  });

  test('refused, and the batch was only the target: nothing more is sent', async () => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))], { results: [rpcError()] });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(1);
    expect(out).toMatchObject({ deleted: false, reason: 'write_failed' });
  });

  test.each([
    ['timeout', new TimeoutError({ body: {}, url: 'http://bundler' })],
    ['no receipt', markUserOpSent(new Error('timed out waiting')) as Error],
    ['unknown error', new Error('socket hang up')],
  ])('unknown (%s): nothing more is sent, the entry stays', async (_name, err) => {
    const f = fake(vault(), { results: [err] });
    const out = await forget(f, { id: 'a-target' });
    expect(f.submits).toHaveLength(1);
    expect(out).toMatchObject({ deleted: false, complete: false, reason: 'write_unknown', writes_used: 0 });
    expect(out.user_note).toBe('I could not confirm the removal. Ask me again in a minute.');
    expect(f.list.size).toBe(1);
  });
});

// Core after 2.9.0-rc.2 can name a summary in `rewrite` and, with the cleaned
// text, in `remaining`. rc.2 never does, so the fake adds it: both cores run
// the same tests.
describe('a cleaned summary that is also in remaining (#934)', () => {
  const CLEANED = 'They also booked a dentist visit in May.';
  const OLD = JSON.parse(crystalBlob('d-crystal')).text as string;
  const both: SweepCore = {
    ...core,
    planForgetSweep: (target, active, rows) => {
      const plan = JSON.parse(core.planForgetSweep(target, active, rows));
      for (const r of plan.rewrite as Array<{ id: string; blob: string }>) {
        if (plan.remaining.some((x: { id: string }) => x.id === r.id)) continue;
        plan.remaining.push({ id: r.id, text: JSON.parse(r.blob).text, kind: 'summary', pinned: false });
      }
      return JSON.stringify(plan);
    },
  };
  const listed = (out: SweepOutcome) => out.remaining.map((r) => [r.id, r.text]).sort();
  const successor = () =>
    crystalBlob('n-clean', {
      superseded_by: 'd-crystal',
      text: CLEANED,
      metadata: { subtype: 'session_crystal', session_id: 'sess-1', topics_discussed: ['dentist'] },
    });
  const own = (over: Partial<SweepDeps>) => {
    const f = fake([row('a-target', factBlob('a-target', SCUBA))], { core: both, ...over });
    f.recent = [row('d-crystal', crystalBlob('d-crystal'))];
    return f;
  };

  test('written: listed once, under the id it has now', async () => {
    const f = fake(vault(), { core: both });
    const out = await forget(f, { id: 'a-target' });
    expect(out.rewritten.map((r) => r.new_id)).toEqual(['new-1']);
    expect(listed(out)).toEqual([['new-1', CLEANED]]);
    expect(out).toMatchObject({ deleted: true, complete: false, reason: 'remaining', remaining_count: 1 });
  });

  test('cleaned by an earlier forget: listed once, under the id of that copy', async () => {
    const f = fake([...vault(), row('n-clean', successor())], { core: both });
    const out = await forget(f, { id: 'a-target' });
    expect(out.rewritten.map((r) => r.new_id)).toEqual(['n-clean']);
    expect(listed(out)).toEqual([['n-clean', CLEANED]]);
  });

  test('batch refused: listed once, with the text it still has', async () => {
    const f = fake(vault(), { core: both, results: [rpcError()] });
    const out = await forget(f, { id: 'a-target' });
    expect(listed(out)).toEqual([['b-copy', SCUBA], ['d-crystal', OLD]]);
    expect(out).toMatchObject({ reason: 'write_failed', remaining_count: 2 });
  });

  test('cleaned by an earlier forget, batch refused: the old id with the old text, once', async () => {
    const f = fake([...vault(), row('n-clean', successor())], { core: both, results: [rpcError()] });
    const out = await forget(f, { id: 'a-target' });
    // The batch only removed the old one: no second copy was sent.
    expect(f.submits[0].map((p) => p.id)).not.toContain('new-1');
    expect(listed(out)).toEqual([['b-copy', SCUBA], ['d-crystal', OLD]]);
    expect(out).toMatchObject({ reason: 'write_failed', remaining_count: 2, rewritten: [] });
  });

  test('its cleaned copy is under way: listed once, with the text it still has', async () => {
    const f = fake(vault(), { core: both });
    f.pending = [row('n-maybe', successor())];
    const out = await forget(f, { id: 'a-target' });
    expect(listed(out).filter(([id]) => id === 'd-crystal')).toEqual([['d-crystal', OLD]]);
    expect(new Set(out.remaining.map((r) => r.id)).size).toBe(out.remaining.length);
    expect(out.remaining_count).toBe(out.remaining.length);
  });

  test('its state cannot be read: listed once, with the text it still has', async () => {
    const out = await forget(own({ removedElsewhere: async () => { throw new Error('read failed'); } }), { id: 'a-target' });
    expect(listed(out)).toEqual([['d-crystal', OLD]]);
  });

  test('it cannot be rewritten: listed once, with the text it still has', async () => {
    const f = fake(vault(), { core: both });
    f.deps.crypto.encryptBlob = () => { throw new Error('encrypt failed'); };
    const out = await forget(f, { id: 'a-target' });
    expect(listed(out)).toEqual([['d-crystal', OLD]]);
  });

  test('deleted on another device: not listed', async () => {
    const out = await forget(own({ removedElsewhere: async () => true }), { id: 'a-target' });
    expect(out).toMatchObject({ complete: true, remaining: [], remaining_count: 0 });
  });

  test('nothing is left of it after the whole list: removed, not listed', async () => {
    const f = fake(vault(), { core: both });
    f.list.add({ id: 'earlier', text: 'User booked a dentist visit' });
    const out = await forget(f, { id: 'a-target' });
    expect(out.rewritten).toEqual([expect.objectContaining({ id: 'd-crystal', new_id: null })]);
    expect(out).toMatchObject({ complete: true, remaining: [], remaining_count: 0 });
  });
});

describe('a memory that ends in half an emoji', () => {
  test('is forgotten, and the list still works after it', async () => {
    const blob = JSON.parse(factBlob('a-target', SCUBA));
    blob.text = `${SCUBA} \ud83d`;
    const f = fake([row('a-target', JSON.stringify(blob)), row('b-other', factBlob('b-other', 'User drinks oat milk'))]);
    const out = await forget(f, { id: 'a-target' });
    expect(out).toMatchObject({ deleted: true, complete: true });
    expect(tombstoned(f.submits[0])).toEqual(['a-target']);
    expect(checkWrite(core, SCUBA, null, f.list.entries())).not.toBeNull();
  });
});
