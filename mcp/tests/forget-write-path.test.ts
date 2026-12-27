/**
 * #934: what the write path does with the list of forgotten facts. The logic
 * lives in `forget/write-path.ts` with injected I/O (index.ts boots a server on
 * import), with the real core.
 */

import { ForgottenGate, ForgottenList, mayForget, type GuardCore } from '../src/forget/guard';
import {
  isForgotten,
  prepareSummary,
  batchFailure, writeFailure, removalFailure, MAX_BATCH_CALLS,
  MAX_BATCH_BYTES,
  reportBatches,
  sendFactGroups,
  submitRewrite,
  type FactGroup,
  type SummaryDeps,
} from '../src/forget/write-path';
import { CONFIRM_TOKEN_MIN_AGE_MS, ConfirmationStore } from '../src/pii';
import { MemoryBeingForgottenError, RecentWrites } from '../src/subgraph/recent-writes';

const core = require('@totalreclaw/core') as GuardCore;

const SCUBA = 'User wants to get a scuba diving certification';
const BIPOLAR = 'User has bipolar disorder';
const OTHER = 'User stopped working night shifts';

const listed = (...texts: string[]) => {
  const list = new ForgottenList();
  texts.forEach((text, i) => list.add({ id: `f-${i + 1}`, text }));
  return list;
};

const group = (factId: string, start: number, end: number, over: Partial<FactGroup> = {}): FactGroup => ({
  factId,
  text: `User likes ${factId}`,
  embedding: [1, 0],
  start,
  end,
  ...over,
});

async function run(list: ForgottenList, groups: FactGroup[], payloadCount: number, success = true) {
  const sends: number[][] = [];
  const dropped: string[] = [];
  const stored: string[] = [];
  const out = await sendFactGroups({
    core,
    list,
    groups,
    payloadCount,
    size: () => 1000,
    tooLarge: () => {},
    isBlocked: () => false,
    dropped: (g) => dropped.push(g.factId),
    stored: (g) => stored.push(g.factId),
    send: async (keep) => {
      sends.push(Array.from({ length: payloadCount }, (_v, i) => i).filter(keep));
      return { success, txHash: '0x1' };
    },
  });
  return { out, sends, dropped, stored };
}

describe('the facts of one remember call', () => {
  test('a dropped fact takes its tombstone with it; a tombstone outside a group is sent', async () => {
    const groups = [group('a', 0, 2, { text: SCUBA }), group('b', 2, 3)];
    const r = await run(listed(SCUBA), groups, 4);
    expect(r.sends).toEqual([[2, 3]]);
    expect(r.dropped).toEqual(['a']);
    expect(r.stored).toEqual(['b']);
  });

  test('a tombstone two facts need stays when only one of them is dropped', async () => {
    // 0: the old row's tombstone (queued with the first fact), 1 and 2: the facts.
    const groups = [group('a', 0, 2, { text: SCUBA }), group('b', 2, 3, { needs: [0] })];
    const r = await run(listed(SCUBA), groups, 3);
    expect(r.sends).toEqual([[0, 2]]);
    expect(r.dropped).toEqual(['a']);
  });

  test('a tombstone nobody is left to need goes with its group', async () => {
    const groups = [group('a', 0, 2, { text: SCUBA }), group('b', 2, 3, { text: SCUBA, needs: [0] }), group('c', 3, 4)];
    const r = await run(listed(SCUBA), groups, 4);
    expect(r.sends).toEqual([[3]]);
  });

  test('every fact dropped and no other payload: nothing is sent', async () => {
    const r = await run(listed(SCUBA), [group('a', 0, 2, { text: SCUBA })], 2);
    expect(r.sends).toEqual([]);
    expect(r.out).toBeNull();
  });

  test('a fact the user said yes to is sent, and its entry is released once stored', async () => {
    const list = listed(SCUBA);
    const r = await run(list, [group('a', 0, 1, { text: SCUBA, exemptIds: new Set(['f-1']), releaseIds: ['f-1'] })], 1);
    expect(r.sends).toEqual([[0]]);
    expect(r.stored).toEqual(['a']);
    expect(list.size).toBe(0);
  });

  test('a batch that is not written releases nothing', async () => {
    const list = listed(SCUBA);
    const r = await run(list, [group('a', 0, 1, { text: SCUBA, exemptIds: new Set(['f-1']), releaseIds: ['f-1'] })], 1, false);
    expect(r.stored).toEqual([]);
    expect(list.size).toBe(1);
  });

  test('the reason is checked like the text', () => {
    const list = listed(BIPOLAR);
    expect(isForgotten(core, list, { text: OTHER, embedding: null })).toBe(false);
    expect(isForgotten(core, list, { text: OTHER, embedding: null, reasoning: BIPOLAR })).toBe(true);
    expect(isForgotten(core, list, { text: OTHER, embedding: null, reasoning: BIPOLAR, exemptIds: new Set(['f-1']) })).toBe(false);
  });

  test('an automatic write loses a forgotten reason and keeps the fact', async () => {
    const dropReason = jest.fn();
    const g = group('a', 0, 1, { text: OTHER, reasoning: BIPOLAR, dropReason });
    const r = await run(listed(BIPOLAR), [g], 1);
    expect(dropReason).toHaveBeenCalledTimes(1);
    expect(r.stored).toEqual(['a']);
  });

  test('a forget between the check and the send also takes the reason out', async () => {
    const list = listed();
    const events: string[] = [];
    const g = group('a', 0, 1, { text: OTHER, reasoning: BIPOLAR, dropReason: () => events.push('reason out') });
    await sendFactGroups({
      core,
      list,
      groups: [g],
      payloadCount: 1,
      size: () => 1000,
      tooLarge: () => {},
      isBlocked: () => false,
      dropped: () => events.push('dropped'),
      stored: () => events.push('stored'),
      send: async (_keep, blocked) => {
        list.add({ id: 'f-1', text: BIPOLAR });
        if (blocked()) {
          events.push('stopped');
          throw new MemoryBeingForgottenError();
        }
        events.push('sent');
        return { success: true, txHash: '0x1' };
      },
    });
    expect(events).toEqual(['stopped', 'reason out', 'sent', 'stored']);
  });
});

describe('the explicit path asks about the reason too', () => {
  let now = 1_700_000_000_000;
  const setup = (list: ForgottenList) =>
    new ForgottenGate(list, () => core, new ConfirmationStore(() => now), () => now);
  const stop = (v: ReturnType<ForgottenGate['check']>) => {
    if (v.kind !== 'stop') throw new Error('expected a stop');
    return v.result;
  };

  test('a forgotten reason asks; the token is bound to text and reason', () => {
    const gate = setup(listed(BIPOLAR, SCUBA));
    const first = stop(gate.check(OTHER, null, undefined, BIPOLAR));
    expect(first).toMatchObject({ stored: false, confirmation_required: 'restates_forgotten' });
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check(OTHER, null, first.confirm_token, SCUBA).kind).toBe('stop');
    const second = stop(gate.check(OTHER, null, undefined, BIPOLAR));
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check(OTHER, null, second.confirm_token, BIPOLAR)).toMatchObject({ kind: 'proceed', releaseIds: ['f-1'] });
  });

  test('a second question on the same call keeps the ids to release', () => {
    const gate = setup(listed(SCUBA));
    const first = stop(gate.check(SCUBA, null, undefined));
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    expect(gate.check(SCUBA, null, first.confirm_token)).toMatchObject({ releaseIds: ['f-1'] });
    // The next call carries another token (pinned or sensitive-data question).
    expect(gate.check(SCUBA, null, 'token-of-another-question')).toMatchObject({ kind: 'proceed', releaseIds: ['f-1'] });
    gate.stored(SCUBA);
    expect(gate.check(SCUBA, null, undefined).kind).toBe('stop');
  });

  test('old grants are dropped when there are many', () => {
    const texts = Array.from({ length: 40 }, (_v, i) => `User collects stamps from country number ${i}`);
    const gate = setup(listed(...texts));
    const confirm = (text: string) => {
      const first = stop(gate.check(text, null, undefined));
      now += CONFIRM_TOKEN_MIN_AGE_MS;
      expect(gate.check(text, null, first.confirm_token).kind).toBe('proceed');
    };
    texts.forEach(confirm);
    expect(gate.grantCount).toBe(32);
  });
});

describe('a yes releases only what the question named', () => {
  const PORTO = 'User lives in Porto with Maria';
  const HOSPITAL = 'Maria was in hospital in Porto';
  let now = 1_700_000_000_000;
  const setup = (list: ForgottenList) =>
    new ForgottenGate(list, () => core, new ConfirmationStore(() => now), () => now);
  const ask = (gate: ForgottenGate, text: string, token?: unknown) => {
    const v = gate.check(text, null, token);
    if (v.kind !== 'stop') throw new Error('expected a stop');
    return v.result;
  };
  const yes = (gate: ForgottenGate, text: string, question: Record<string, unknown>) => {
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    return gate.check(text, null, question.confirm_token);
  };

  test('the other fact about the same things stays on the list', () => {
    const gate = setup(listed(PORTO, HOSPITAL));
    const question = ask(gate, PORTO);
    expect(question.restates).toEqual([{ fact_id: 'f-1', text: PORTO }]);
    expect(yes(gate, PORTO, question)).toMatchObject({ kind: 'proceed', releaseIds: ['f-1'] });
  });

  test('every restated line is named and released', () => {
    const gate = setup(listed(PORTO, HOSPITAL));
    const both = `${PORTO}\n${HOSPITAL}`;
    const question = ask(gate, both);
    expect(question).toMatchObject({ fact_id: 'f-1' });
    expect(question.restates).toEqual([
      { fact_id: 'f-1', text: PORTO },
      { fact_id: 'f-2', text: HOSPITAL },
    ]);
    expect(yes(gate, both, question)).toMatchObject({ releaseIds: ['f-1', 'f-2'] });
  });

  test('more than three: only the one asked about is released, and it does not ask for ever', () => {
    const texts = Array.from({ length: 4 }, (_v, i) => `User collects stamps from country number ${i}`);
    const gate = setup(listed(...texts));
    const all = texts.join('\n');
    const question = ask(gate, all);
    expect(question.restates).toEqual([{ fact_id: 'f-1', text: texts[0] }]);
    expect(yes(gate, all, question)).toMatchObject({ kind: 'proceed', releaseIds: ['f-1'] });
  });

  test('a forget between the question and the yes is asked about, and the earlier yes counts', () => {
    const list = listed(PORTO);
    const gate = setup(list);
    const both = `${PORTO}\n${HOSPITAL}`;
    const first = ask(gate, both);
    list.add({ id: 'f-2', text: HOSPITAL });
    now += CONFIRM_TOKEN_MIN_AGE_MS;
    const second = ask(gate, both, first.confirm_token);
    expect(second.restates).toEqual([{ fact_id: 'f-2', text: HOSPITAL }]);
    expect(yes(gate, both, second)).toMatchObject({ kind: 'proceed', releaseIds: ['f-1', 'f-2'] });
  });
});

describe('a second forget of one id', () => {
  test.each([
    ['exists', false, true],
    ['inactive', false, false],
    ['missing', false, false],
    ['inactive', true, true],
    ['missing', true, true],
  ] as const)('lookup %s, forgotten before: %s', (lookup, before, goes) => {
    const list = new ForgottenList();
    if (before) list.add({ id: 'x', text: SCUBA });
    expect(mayForget(lookup, list, 'x')).toBe(goes);
  });
});

describe('a rewrite (pin, unpin, retype, set_scope)', () => {
  const OWNER = '0xabc';
  const rec = { id: 'new', encryptedBlob: 'aa', decayScore: 1, timestamp: '2026-01-02T03:04:05.000Z' };
  const copyOf = (text: string) => JSON.stringify({ id: 'new', text, type: 'claim' });
  const rewrite = (
    list: ForgottenList,
    cache: RecentWrites,
    submit: (b: () => void) => Promise<{ success: boolean }>,
    blob = copyOf(OTHER),
    guard = core,
  ) =>
    submitRewrite({
      core: guard,
      cache,
      owner: OWNER,
      list,
      rewrite: { replaces: 'old', records: [rec], blob },
      submit,
      outcome: () => 'unknown',
    });

  // The memory is still there, so the answer must not say it is gone.
  const STILL_HOLDS = 'This memory still holds something you forgot. Forget it, or save it again without that part.';

  test('a copy that cannot be checked is not written', async () => {
    const list = new ForgottenList();
    list.add({ id: 'another-id', text: SCUBA });
    let sent = 0;
    const broken: GuardCore = {
      checkForgottenWrite: core.checkForgottenWrite,
      cleanSummary: core.cleanSummary,
      rowHits: () => {
        throw new Error('core');
      },
    };
    const send = async () => {
      sent++;
      return { success: true };
    };
    await expect(rewrite(list, new RecentWrites(), send, copyOf(OTHER), broken)).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(0);
  });

  // A pin of a copy that the forget removed, after the answer of the forget.
  test('a row that states a forgotten memory is not written again, whatever its id', async () => {
    const list = new ForgottenList();
    list.add({ id: 'another-id', text: SCUBA });
    let sent = 0;
    const send = async () => {
      sent++;
      return { success: true };
    };
    await expect(rewrite(list, new RecentWrites(), send, copyOf(SCUBA))).rejects.toThrow(STILL_HOLDS);
    await expect(rewrite(list, new RecentWrites(), send, copyOf(SCUBA))).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(0);
    await rewrite(list, new RecentWrites(), send, copyOf(OTHER));
    expect(sent).toBe(1);
  });

  test('a forget that runs while the copy is prepared stops it at the send', async () => {
    const list = new ForgottenList();
    let sent = 0;
    await expect(
      rewrite(
        list,
        new RecentWrites(),
        async (beforeSend) => {
          list.add({ id: 'another-id', text: SCUBA });
          beforeSend();
          sent++;
          return { success: true };
        },
        copyOf(SCUBA),
      ),
    ).rejects.toThrow(STILL_HOLDS);
    expect(sent).toBe(0);
  });

  test('a forgotten memory is not copied', async () => {
    const list = new ForgottenList();
    list.add({ id: 'old', text: SCUBA });
    let sent = 0;
    await expect(
      rewrite(list, new RecentWrites(), async () => {
        sent++;
        return { success: true };
      }),
    ).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(0);
  });

  test('the old memory is named: a removal under way stops the send', async () => {
    const cache = new RecentWrites();
    let sent = 0;
    await expect(
      rewrite(new ForgottenList(), cache, async (beforeSend) => {
        cache.markRemoving(OWNER, ['old']);
        beforeSend();
        sent++;
        return { success: true };
      }),
    ).rejects.toBeInstanceOf(MemoryBeingForgottenError);
    expect(sent).toBe(0);
  });
});

describe('a new summary', () => {
  const summary = (text: string) =>
    JSON.stringify({ id: 's', text, type: 'summary', source: 'derived', metadata: { subtype: 'session_crystal' } });

  const deps = (list: ForgottenList): SummaryDeps => ({
    core,
    list,
    owner: '0xabc',
    embed: async (text) => [text.length, 1],
    tags: (text, e) => [...text.toLowerCase().split(/\W+/).filter(Boolean).map((w) => `w:${w}`), `lsh:${e[0]}`],
    fingerprint: (text) => `fp:${text}`,
    encryptBlob: (p) => Buffer.from(p).toString('hex'),
    encryptEmbedding: (e) => JSON.stringify(e),
    newId: () => 'new-1',
    decayScore: 1,
  });

  test('tags, fingerprint and embedding come from the cleaned text', async () => {
    const out = await prepareSummary(deps(listed(SCUBA)), summary(`${SCUBA}. They booked a dentist visit.`));
    expect(out).not.toBeNull();
    const clean = 'They booked a dentist visit.';
    expect(out!.text).toBe(clean);
    expect(out!.payload.blindIndices).toContain('w:dentist');
    expect(out!.payload.blindIndices).not.toContain('w:scuba');
    expect(out!.payload.blindIndices).toContain(`lsh:${clean.length}`);
    expect(out!.payload.contentFp).toBe(`fp:${clean}`);
    expect(out!.payload.encryptedEmbedding).toBe(JSON.stringify([clean.length, 1]));
    expect(Buffer.from(out!.payload.encryptedBlob, 'hex').toString()).not.toContain('scuba');
  });

  test('nothing left: not stored', async () => {
    expect(await prepareSummary(deps(listed(SCUBA)), summary(`${SCUBA}.`))).toBeNull();
  });

  test('a blob that cannot be parsed after cleaning leaks no text', async () => {
    const broken = { ...core, cleanSummary: () => JSON.stringify({ blob: 'secret words', dropped: [] }) } as GuardCore;
    await expect(prepareSummary({ ...deps(listed(SCUBA)), core: broken }, summary('x'))).rejects.toThrow(
      /^the cleaned summary is unreadable$/,
    );
  });
});

// ── One call, several UserOps: the bundler refuses one over 120,000 bytes ──

const { LSHHasher } = require('../src/subgraph/lsh') as typeof import('../src/subgraph/lsh');
const { KeyedTagger } = require('../src/subgraph/keyed-tags') as typeof import('../src/subgraph/keyed-tags');
const chain = require('../src/subgraph/crypto') as typeof import('../src/subgraph/crypto');
const { encodeRecordKeyed } = require('../src/subgraph/protobuf') as typeof import('../src/subgraph/protobuf');
const { RelayBusyError } = require('../src/subgraph/relay-busy') as typeof import('../src/subgraph/relay-busy');
const { encodeEmbeddingPayload } = require('../src/embedding-codec') as typeof import('../src/embedding-codec');
const { buildV1ClaimBlob } = require('../src/claims-helper') as typeof import('../src/claims-helper');

/** The bytes a fact of `chars` characters has on the chain, built as the server builds it. */
function factBytes(chars: number, n: number): number {
  const key = Buffer.alloc(32, 7);
  const words = Array.from({ length: Math.ceil(chars / 6) }, (_v, i) => `w${(n * 131 + i * 17) % 997}x`);
  const text = words.join(' ').slice(0, chars);
  const vector = Array.from({ length: 640 }, (_v, i) => Math.sin(i + n) / 20);
  const tagger = new KeyedTagger(key, key, new LSHHasher(Buffer.alloc(32, 3), 640));
  return encodeRecordKeyed({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    timestamp: new Date().toISOString(),
    owner: `0x${'11'.repeat(20)}`,
    encryptedBlob: Buffer.from(chain.encrypt(buildV1ClaimBlob({ text, type: 'claim', source: 'user' }), key), 'base64').toString('hex'),
    blindIndices: tagger.factTags(text, vector),
    decayScore: 1,
    source: 'mcp_remember',
    contentFp: tagger.contentFp(text),
    agentId: 'mcp-server',
    encryptedEmbedding: chain.encrypt(encodeEmbeddingPayload(vector), key),
  }).length;
}

async function sendSized(sizes: number[], groups: FactGroup[], results: Array<boolean | Error> = []) {
  const sends: number[][] = [];
  const tooLarge: string[] = [];
  const stored: string[] = [];
  const out = await sendFactGroups({
    core,
    list: listed(),
    groups,
    payloadCount: sizes.length,
    size: (i) => sizes[i],
    tooLarge: (g) => tooLarge.push(g.factId),
    isBlocked: () => false,
    dropped: () => {},
    stored: (g) => stored.push(g.factId),
    send: async (keep) => {
      sends.push(sizes.map((_s, i) => i).filter(keep));
      const next = results[sends.length - 1] ?? true;
      if (next instanceof Error) throw next;
      return { success: next, txHash: `0x${sends.length}` };
    },
  });
  return { out, sends, tooLarge, stored };
}

const report = (out: NonNullable<Awaited<ReturnType<typeof sendSized>>['out']>) =>
  reportBatches({
    out,
    meta: () => ({ action: 'created' }),
    index: (g) => Number(g.factId.slice(1)),
    notWritten: () => {},
  });

/** Facts of `chars` characters as groups; `tombstoneAt` queues one with its fact. */
function sized(chars: number[], tombstoneAt = -1) {
  const sizes: number[] = [];
  const groups = chars.map((c, n) => {
    const start = sizes.length;
    sizes.push(factBytes(c, n));
    if (n === tombstoneAt) sizes.push(200);
    return group(`f${n}`, start, sizes.length);
  });
  return { sizes, groups };
}
const bytes = (send: number[], sizes: number[]) => send.reduce((n, i) => n + sizes[i], 0);
/** The relay's answer to a second operation that never got a receipt, or that it refused. */
const lost = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
const refused = (details = 'no') => Object.assign(new Error(details), { name: 'HttpRequestError', status: 403, details });

test('the byte limit is the one of core', () => {
  const rust = require('fs').readFileSync(
    require('path').join(__dirname, '../../rust/totalreclaw-core/src/forget_sweep.rs'),
    'utf8',
  ) as string;
  const value = /pub const MAX_BATCH_BYTES: usize = ([\d_]+);/.exec(rust)![1];
  expect(Number(value.replace(/_/g, ''))).toBe(MAX_BATCH_BYTES);
});

describe('one call is cut into UserOps by size', () => {
  test.each([400, 2000])('15 facts of %i characters go out in several, each under the limit', async (chars) => {
    const { sizes, groups } = sized(Array(15).fill(chars), 4);
    expect(bytes(sizes.map((_s, i) => i), sizes)).toBeGreaterThan(120_000);
    const r = await sendSized(sizes, groups);
    expect(r.sends.length).toBeGreaterThan(1);
    for (const send of r.sends) {
      if (send.length > 1 && !send.includes(4)) expect(bytes(send, sizes)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      expect(bytes(send, sizes)).toBeLessThan(120_000);
    }
    expect(r.sends.flat()).toEqual(sizes.map((_s, i) => i));
    expect(r.sends.find((s) => s.includes(4))).toContain(5);
    expect(r.stored).toHaveLength(15);
    const { results, failed } = report(r.out!);
    expect(failed).toBeUndefined();
    expect(results.some((x) => 'status' in x || 'index' in x)).toBe(false);
  });

  // Six facts in three operations of two.
  const six = () => sized(Array(6).fill(2000).map(() => 300));
  const pairs = () => {
    const { groups } = six();
    return { sizes: Array(6).fill(15_000) as number[], groups };
  };

  test.each([
    ['is refused', refused(), 'not_stored', { stored: 2, notStored: 4, unconfirmed: 0 }],
    ['gets no receipt', lost(), 'unconfirmed', { stored: 2, notStored: 2, unconfirmed: 2 }],
    ['fails after it left', Object.assign(refused(), { userOpSent: true }), 'unconfirmed', { stored: 2, notStored: 2, unconfirmed: 2 }],
    ['is mined but reverted', false, 'not_stored', { stored: 2, notStored: 4, unconfirmed: 0 }],
  ])('the second of three %s: the third is not sent, and each fact says what it is', async (_what, second, status, counts) => {
    const { sizes, groups } = pairs();
    const r = await sendSized(sizes, groups, [true, second as Error | boolean]);
    expect(r.sends).toEqual([[0, 1], [2, 3]]);
    expect(r.stored).toEqual(['f0', 'f1']);
    const { results, failed } = report(r.out!);
    expect(failed).toEqual(counts);
    expect(results.map((x) => [x.index, x.success, x.status])).toEqual([
      [0, true, 'stored'],
      [1, true, 'stored'],
      [2, false, status],
      [3, false, status],
      [4, false, 'not_stored'],
      [5, false, 'not_stored'],
    ]);
  });

  test('the first one without a receipt: only the facts that did not leave say "send it again"', async () => {
    const { sizes, groups } = pairs();
    const r = await sendSized(sizes, groups, [lost()]);
    expect(r.sends).toHaveLength(1);
    const { results, failed } = report(r.out!);
    expect(failed).toEqual({ stored: 0, notStored: 4, unconfirmed: 2 });
    batchFailure(r.out!.error, { results, failed: failed! }, () => '');
    expect(results.slice(0, 2).map((x) => [x.action, x.error])).toEqual(Array(2).fill([
      'unconfirmed',
      'May be stored; check with totalreclaw_recall before you save it again.',
    ]));
    expect(results.slice(2).map((x) => x.error)).toEqual(
      Array(4).fill('Not sent, because an earlier write was not confirmed. Send it again.'),
    );
  });

  test('the only operation of a call without a receipt: nothing says "send again"', async () => {
    const { sizes, groups } = sized([300, 300]);
    const r = await sendSized(sizes, groups, [lost()]);
    expect(r.sends).toHaveLength(1);
    const { results, failed } = report(r.out!);
    const answer = batchFailure(r.out!.error, { results, failed: failed! }, () => '');
    expect(answer.error).toContain('0 stored, 0 not stored, 2 unconfirmed');
    expect(JSON.stringify([answer, results])).not.toMatch(/send (it|the "not_stored" ones) again/i);
    expect(results.every((x) => x.action === 'unconfirmed')).toBe(true);
  });

  test('two facts that replace the same memory travel with its tombstone', async () => {
    const r = await sendSized([20_000, 200, 20_000], [group('f0', 0, 2), group('f1', 2, 3, { needs: [1] })]);
    expect(r.sends).toEqual([[0, 1, 2]]);
  });

  test('a very large fact goes alone, and one no operation can take is refused by itself', async () => {
    const { sizes, groups } = sized([300, 3_000, 300, 60_000]);
    expect(sizes[1]).toBeGreaterThan(MAX_BATCH_BYTES);
    expect(sizes[3]).toBeGreaterThan(115_000);
    const r = await sendSized(sizes, groups);
    expect(r.sends).toEqual([[0], [1], [2]]);
    expect(r.tooLarge).toEqual(['f3']);
  });
});

describe('one operation has at most 30 calls', () => {
  test('the limit is the one of core', () => {
    const rust = require('fs').readFileSync(
      require('path').join(__dirname, '../../rust/totalreclaw-core/src/userop.rs'),
      'utf8',
    ) as string;
    expect(Number(/pub const MAX_BATCH_SIZE: usize = (\d+);/.exec(rust)![1])).toBe(MAX_BATCH_CALLS);
  });

  test('five small facts with eight tombstones each: cut by count, each fact with its own', async () => {
    const groups = Array.from({ length: 5 }, (_v, n) => group(`f${n}`, n * 9, n * 9 + 9));
    const r = await sendSized(Array(45).fill(100), groups);
    expect(r.sends.map((s) => s.length)).toEqual([27, 18]);
    expect(r.stored).toHaveLength(5);
  });

  test('tombstones of no fact are cut too, and say when they do not land', async () => {
    const r = await sendSized(Array(40).fill(100), [group('f0', 0, 1)], [true, refused()]);
    expect(r.sends.map((s) => s.length)).toEqual([30, 10]);
    expect(r.out!.removalsFailed).toBe(true);
    expect(report(r.out!).failed).toBeUndefined();
    expect(removalFailure(r.out!.error, () => '')).toContain('may still be there. no');
  });

  test.each<[string, Error | boolean]>([['refused', refused()], ['reverted', false]])(
    'an operation with tombstones only that is %s is reported',
    async (_what, result) => {
      const r = await sendSized([100, 100], [], [result]);
      expect(r.out!.removalsFailed).toBe(true);
    },
  );

  test('all landed: nothing to report', async () => {
    const r = await sendSized(Array(40).fill(100), [group('f0', 0, 1)]);
    expect(r.out!).not.toHaveProperty('removalsFailed');
  });
});

describe('what the call says when not every fact is stored', () => {
  const some = { stored: 3, notStored: 10, unconfirmed: 2 };
  const none = { stored: 0, notStored: 15, unconfirmed: 0 };
  const quota = () => 'Monthly limit reached.';
  const say = (error: unknown, failed: typeof some) => batchFailure(error, { results: [], failed }, quota);

  test('counts, and what to send again', () => {
    expect(say(refused('relay down'), some).error).toBe(
      'relay down Of 15 facts, 3 stored, 10 not stored, 2 unconfirmed. Send the "not_stored" ones again. The "unconfirmed" ones may be stored; check with totalreclaw_recall before you save one again.',
    );
    expect(say(refused('relay down'), none).error).toBe('relay down');
    expect(say(undefined, none).error).toBe('The write failed on-chain.');
  });

  test('a fact that certainly did not leave says to send it again', () => {
    const results = [{ success: false, fact_id: 'a', tx_hash: undefined, status: 'not_stored' as const, error: '' }];
    batchFailure(refused('relay down'), { results, failed: none }, quota);
    expect(results[0].error).toBe('relay down Not stored; send it again.');
  });

  test('a spent allowance in the middle of a call is still the quota answer', () => {
    const answer = say(refused('quota_exceeded'), some);
    expect(answer.error).toBe('quota_exceeded');
    expect(answer.message).toContain('Monthly limit reached. Of 15 facts, 3 stored');
    expect(answer.upgrade_url).toBeDefined();
  });

  test('a spent allowance: the facts were not sent and not counted, and wait for the reset', () => {
    const results = [{ success: false, fact_id: 'a', tx_hash: undefined, status: 'not_stored' as const, error: '' }];
    const answer = batchFailure(refused('quota_exceeded'), { results, failed: { ...some, unconfirmed: 0 } }, quota);
    expect(answer.message).toContain('were not sent and not counted; send them after the limit resets.');
    expect(answer.message).not.toContain('ones again');
    expect(results[0].error).toBe('Monthly limit reached. Not sent and not counted; send it after the limit resets.');
  });

  test.each([
    ['a spent allowance', refused('quota_exceeded'), { why: 'quota' }],
    ['a busy service', new RelayBusyError(600, 'http://relay.invalid'), { why: 'busy', retryAfterS: 600 }],
    ['a revert', undefined, { why: 'refused' }],
    ['a 403', refused(), { why: 'refused' }],
    ['a 429 with no time to wait', Object.assign(new Error('slow down'), { name: 'HttpRequestError', status: 429 }), { why: 'busy' }],
    ['a bundler error', Object.assign(new Error('AA25'), { name: 'RpcRequestError', code: -32500 }), { why: 'refused' }],
    ['no receipt', lost(), { why: 'other' }],
    ['a 502', Object.assign(new Error('bad gateway'), { name: 'HttpRequestError', status: 502 }), { why: 'other' }],
    ['no network', Object.assign(new Error('fetch failed'), { userOpNotSent: true }), { why: 'other' }],
  ])('what an automatic writer waits for: %s', (_what, error, expected) => {
    expect(writeFailure(error)).toEqual(expected);
  });

  test('a busy service in the middle of a call: nothing more was sent', () => {
    const busy = new RelayBusyError(3600, 'http://relay.invalid');
    expect(say(busy, some).error).toContain('The service is busy. Nothing more was sent. Try again in about 60 minutes. Of 15 facts');
    expect(say(busy, none).error).toBe('The service is busy. Nothing was sent. Try again in about 60 minutes.');
  });
});
