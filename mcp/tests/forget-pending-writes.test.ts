/**
 * #934: writes that run beside a forget. A write that may be stored is kept as
 * pending; a rewrite of a memory that is being forgotten writes nothing.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  MemoryBeingForgottenError,
  RecentWrites,
  TOMBSTONE_BLOB_HEX,
  sendUnblocked,
  submitTracked,
} from '../src/subgraph/recent-writes';
import { forgetNotFoundResponse } from '../src/tools/forget';
import { submitWithDataEdgeRefresh } from '../src/subgraph/dataedge-refresh';

const OWNER = '0xabc';
const rec = (id: string, blob = 'aa') => ({ id, encryptedBlob: blob, decayScore: 1, timestamp: '2026-01-02T03:04:05.000Z' });
const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

function send(
  cache: RecentWrites,
  result: boolean | Error,
  opts: { replaces?: string; records?: ReturnType<typeof rec>[]; outcome?: 'refused' | 'unknown' } = {},
) {
  let pendingDuring: string[] = [];
  let calls = 0;
  const done = submitTracked({
    cache,
    owner: OWNER,
    records: opts.records ?? [rec('old', TOMBSTONE_BLOB_HEX), rec('new')],
    replaces: opts.replaces,
    outcome: () => opts.outcome ?? 'unknown',
    submit: async () => {
      calls++;
      pendingDuring = ids(cache.pendingFor(OWNER));
      if (result instanceof Error) throw result;
      return { success: result, txHash: '0x1' };
    },
  });
  return { done, pendingDuring: () => pendingDuring, calls: () => calls };
}

describe('submitTracked', () => {
  test('a new row is pending while it is sent, and recorded once written', async () => {
    const cache = new RecentWrites();
    const s = send(cache, true);
    await s.done;
    expect(s.pendingDuring()).toEqual(['new']);
    expect(ids(cache.pendingFor(OWNER))).toEqual([]);
    expect(ids(cache.entriesFor(OWNER))).toEqual(['new']);
    expect(cache.isTombstoned(OWNER, 'old')).toBe(true);
  });

  test('a reverted or refused batch leaves nothing pending', async () => {
    const cache = new RecentWrites();
    await send(cache, false).done;
    await expect(send(cache, new Error('no'), { outcome: 'refused' }).done).rejects.toThrow('no');
    expect(ids(cache.pendingFor(OWNER))).toEqual([]);
    expect(ids(cache.entriesFor(OWNER))).toEqual([]);
  });

  test('an unknown outcome keeps the row pending, and it is not a record of a write', async () => {
    const cache = new RecentWrites();
    await expect(send(cache, new Error('timeout')).done).rejects.toThrow('timeout');
    expect(ids(cache.pendingFor(OWNER))).toEqual(['new']);
    expect(cache.get(OWNER, 'new')).toBeNull();
    expect(ids(cache.entriesFor(OWNER))).toEqual([]);
    // A later tombstone does not prove that the first write will not land.
    cache.recordTombstone(OWNER, 'new');
    expect(ids(cache.pendingFor(OWNER))).toEqual(['new']);
  });

  test.each(['marked', 'removed'])('a rewrite of a %s memory sends nothing', async (state) => {
    const cache = new RecentWrites();
    if (state === 'marked') cache.markRemoving(OWNER, ['old']);
    else cache.recordTombstone(OWNER, 'old');
    const s = send(cache, true, { replaces: 'old' });
    await expect(s.done).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    await expect(s.done).rejects.toThrow('This memory was forgotten or replaced. Nothing was changed.');
    expect(s.calls()).toBe(0);
    expect(ids(cache.pendingFor(OWNER))).toEqual([]);
  });

  test('a send stopped right before it leaves nothing pending', async () => {
    const cache = new RecentWrites();
    let sent = 0;
    const done = submitTracked({
      cache,
      owner: OWNER,
      records: [rec('new')],
      blocked: () => true,
      outcome: () => 'unknown',
      submit: async (beforeSend) => {
        beforeSend();
        sent++;
        return { success: true };
      },
    });
    await expect(done).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(0);
    expect(ids(cache.pendingFor(OWNER))).toEqual([]);
  });

  test('a resend to a new DataEdge is checked again', async () => {
    let forgotten = false;
    let sent = 0;
    const state = { dataEdgeAddress: '0x01', chainId: 100 };
    const done = submitWithDataEdgeRefresh({
      state,
      buildConfig: async () => ({ dataEdgeAddress: state.dataEdgeAddress }),
      beforeSend: () => {
        if (forgotten) throw new MemoryBeingForgottenError();
      },
      submit: async () => {
        sent++;
        // Refused before anything was sent; a forget runs before the resend.
        forgotten = true;
        throw Object.assign(new Error('rejected'), { data: { reason: 'sponsorship_call_not_allowed' } });
      },
      refetch: async () => ({ billingResolved: true, chainId: 100, dataEdgeAddress: '0x02' }),
      envOverride: () => undefined,
      limiter: { lastAt: null, inflight: null },
      log: () => {},
    });
    await expect(done).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(1);
  });

  test('a forget between the check and the send: the neighbours are sent, the forgotten one is not', async () => {
    const forgotten = new Set<string>();
    const dropped: string[] = [];
    const sends: string[][] = [];
    const out = await sendUnblocked({
      items: ['one', 'two', 'three'],
      forgotten: (t: string) => forgotten.has(t),
      dropped: (t) => dropped.push(t),
      send: async (kept, blocked) => {
        // The forget runs while the first batch is prepared.
        forgotten.add('two');
        if (blocked()) throw new MemoryBeingForgottenError();
        sends.push(kept);
        return 'tx';
      },
    });
    expect(sends).toEqual([['one', 'three']]);
    expect(dropped).toEqual(['two']);
    expect(out).toEqual({ sent: ['one', 'three'], result: 'tx' });
  });

  test('everything forgotten: nothing is sent', async () => {
    const out = await sendUnblocked({
      items: ['one'],
      forgotten: () => true,
      dropped: () => {},
      send: async () => {
        throw new Error('must not send');
      },
    });
    expect(out).toBeNull();
  });

  test('another error is not retried', async () => {
    let sends = 0;
    const run = (error: Error) =>
      sendUnblocked({
        items: ['one'],
        forgotten: () => false,
        dropped: () => {},
        send: async () => {
          sends++;
          throw error;
        },
      });
    await expect(run(new Error('boom'))).rejects.toThrow('boom');
    // A stopped rewrite (the old row, not the text): nothing to drop.
    await expect(run(new MemoryBeingForgottenError())).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sends).toBe(2);
  });

  test('marks are counted: two forgets of one id, then both release', async () => {
    const cache = new RecentWrites();
    const a = cache.markRemoving(OWNER, ['old']);
    const b = cache.markRemoving(OWNER, ['old']);
    a();
    a();
    expect(cache.isRemoving(OWNER, 'old')).toBe(true);
    b();
    expect(cache.isRemoving(OWNER, 'old')).toBe(false);
  });
});

describe('every fact write of the server is tracked', () => {
  const read = (f: string) => fs.readFileSync(path.join(__dirname, '../src', f), 'utf-8');

  test('index.ts sends no new row around submitTracked', () => {
    const src = read('index.ts');
    // The one direct call is the helper itself.
    expect(src.match(/submitBatchForState\(/g)).toHaveLength(2);
    expect(src.match(/sendTracked\(/g)!.length).toBeGreaterThanOrEqual(6);
  });

  test('remember and debrief are checked again before each send; forgets run one at a time', () => {
    const src = read('index.ts');
    expect(src).toContain('beforeSend,');
    expect(src.match(/sendUnblocked\(/g)!.length).toBeGreaterThanOrEqual(2);
    expect(src).toContain('beforeResend: beforeSend');
    expect(src).toContain('return oneForgetAtATime(() => ');
  });

  test.each(['tools/pin.ts', 'tools/retype.ts'])('%s names the memory it replaces', (file) => {
    expect(read(file)).toMatch(/submitBatch\(payloads, \{\s*replaces: /);
    expect(read(file)).toContain('MemoryBeingForgottenError');
  });
});

test.each(['missing', 'inactive'] as const)('an %s id: deleted false, "Memory not found", nothing written', (why) => {
  const body = JSON.parse(forgetNotFoundResponse('id-1', why).content[0].text);
  expect(body).toMatchObject({ deleted: false, fact_id: 'id-1', error: 'Memory not found', deleted_count: 0, fact_ids: [] });
});
