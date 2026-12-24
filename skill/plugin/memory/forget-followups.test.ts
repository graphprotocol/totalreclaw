/**
 * Follow-ups of the forget guards (#934), with the real core and a saved list.
 * Run with: npx tsx memory/forget-followups.test.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SharedForgottenList } from '../forget/ledger.js';
import { guardedStore, hiddenRows, rankAllowed, writeGuard } from './forget-write-guard.js';
import { guardCuration } from './forget-op.js';
import { runCurationOp } from './curation-op.js';
import { pinConfirmations } from './pin-confirm.js';
import { fetchAllActiveClaims } from '../digest/digest-sync.js';
import { buildDigestClaim } from '../extraction/claims-helper.js';
import { RecentWrites } from '../forget/recent-writes.js';
import type { ExtractedFact } from '../extraction/extractor.js';

const SCUBA = 'User wants to get a scuba diving certification';
const PIZZA = "User's favourite pizza topping is mushroom";
const OWNER = `0x${'ab'.repeat(20)}`;
const KEY = Buffer.alloc(32, 1);
const core = () => createRequire(import.meta.url)('@totalreclaw/core');
const newDir = () => mkdtempSync(join(tmpdir(), 'follow-'));
const list = (...texts: string[]) => {
  const l = new SharedForgottenList(newDir(), OWNER, KEY, core);
  texts.forEach((text, i) => l.add({ id: `f${i}`, text }));
  return l;
};
const doc = (text: string) => JSON.stringify({ id: 'r', text, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z' });
const unreadableList = () => {
  const dir = newDir();
  writeFileSync(join(dir, `forget-ledger-${OWNER}.sealed`), 'broken');
  return new SharedForgottenList(dir, OWNER, KEY, core);
};

const tests: Array<[string, () => Promise<void> | void]> = [
  ['only the reason is forgotten: the fact stays without it', () => {
    const l = list();
    const guard = writeGuard(l);
    l.add({ id: 'late', text: SCUBA });
    const fact = guard.withoutForgottenReason({ text: PIZZA, type: 'claim', importance: 8, action: 'ADD', reasoning: SCUBA } as unknown as ExtractedFact);
    assert.equal((fact as { reasoning?: string }).reasoning, undefined);
    assert.equal(guard.blocks(fact, null, ''), false);
  }],
  ['rows that cannot be read and digest rows are not checked', () => {
    const digest = buildDigestClaim({ digestJson: JSON.stringify({ prompt_text: SCUBA }), compiledAt: new Date().toISOString() });
    const rows = [{ id: 'a', plaintext: '' }, { id: 'b', plaintext: digest }, { id: 'c', plaintext: doc(SCUBA) }];
    assert.deepEqual([...hiddenRows(OWNER, rows, list(SCUBA), new RecentWrites())], [2]);
  }],
  ['ranking checks what came out, not the whole pool', () => {
    const l = list(SCUBA);
    const pool = Array.from({ length: 300 }, (_, i) => ({ id: `r${i}` }));
    const text = (id: string) => doc(id === 'r0' || id === 'r3' ? SCUBA : PIZZA);
    const asked: string[] = [];
    let rounds = 0;
    const out = rankAllowed(pool, (c) => { rounds++; return c.slice(0, 5); }, (id) => { asked.push(id); return text(id); }, l);
    assert.deepEqual(out.map((r) => r.id), ['r1', 'r2', 'r4', 'r5', 'r6']);
    assert.equal(rounds, 2);
    assert.equal(asked.length, 7); // five, then the two that moved up
    assert.deepEqual(rankAllowed(pool, (c) => c.slice(0, 2), () => { throw new Error('no list, no check'); }, list()).length, 2);
  }],
  ['a confirmed save releases every entry it states', async () => {
    const l = list(SCUBA, SCUBA, SCUBA, SCUBA, SCUBA, 'User keeps bees behind the mill');
    const store = guardedStore(async () => ({ ok: true, stored: 1 }), () => l);
    const first = await store({ text: SCUBA });
    pinConfirmations.noteUserTurn();
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      const out = await store({ text: SCUBA, confirmToken: String(first.details?.confirm_token) });
      assert.equal(out.stored, 1, JSON.stringify(out));
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(l.entries().map((e) => e.id), ['f5']);
  }],
  ['a core error after a confirmed save keeps the entries', async () => {
    const real = createRequire(import.meta.url)('@totalreclaw/core');
    const rowHits = real.rowHits;
    const l = list(SCUBA, 'User keeps bees behind the mill');
    const store = guardedStore(async () => ({ ok: true, stored: 1 }), () => l);
    const first = await store({ text: SCUBA });
    pinConfirmations.noteUserTurn();
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    real.rowHits = () => { throw new Error('core'); };
    try {
      await store({ text: SCUBA, confirmToken: String(first.details?.confirm_token) });
    } finally {
      real.rowHits = rowHits;
      Date.now = realNow;
    }
    // Only the entry that was asked about goes.
    assert.deepEqual(l.entries().map((e) => e.id), ['f1']);
  }],
  ['a confirmed text with half a character releases only what it states', async () => {
    const l = list(SCUBA, 'User keeps bees behind the mill');
    const store = guardedStore(async () => ({ ok: true, stored: 1 }), () => l);
    const text = `${SCUBA} \ud83d`;
    const first = await store({ text });
    pinConfirmations.noteUserTurn();
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      const out = await store({ text, confirmToken: String(first.details?.confirm_token) });
      assert.equal(out.stored, 1, JSON.stringify(out));
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(l.entries().map((e) => e.id), ['f1']);
  }],
  ['a reason with half a character is asked about too', async () => {
    let saves = 0;
    const store = guardedStore(async () => ({ ok: true, stored: ++saves }), () => list(SCUBA));
    const out = await store({ text: PIZZA, reasoning: `${SCUBA} \ud83d` });
    assert.equal(out.action, 'confirmation_required', JSON.stringify(out));
    assert.equal(saves, 0);
  }],
  ['ranking ends when a hit is not in the pool', () => {
    const out = rankAllowed([{ id: 'a' }], () => [{ id: 'elsewhere' }], () => doc(SCUBA), list(SCUBA));
    assert.deepEqual(out, []);
  }],
  ['the list warns again after it could be read', () => {
    const dir = newDir();
    const path = join(dir, `forget-ledger-${OWNER}.sealed`);
    const l = new SharedForgottenList(dir, OWNER, KEY, core);
    const lines: string[] = [];
    const real = console.warn;
    console.warn = (line: string) => { lines.push(line); };
    try {
      writeFileSync(path, 'broken');
      l.entries();
      l.add({ id: 'a', text: SCUBA });
      l.entries();
      writeFileSync(path, 'broken again');
      l.entries();
    } finally {
      console.warn = real;
    }
    assert.equal(lines.length, 2, lines.join('\n'));
  }],
  ['pin, retype and the others say when the list cannot be read', async () => {
    const deps = guardCuration({
      owner: OWNER, fetchFactById: async () => null, submitBatch: async () => ({ success: true }),
    }, new RecentWrites(), unreadableList());
    assert.equal(deps.checkOff?.(), true);
    const result = await runCurationOp({ op: 'pin', factId: 'x' }, {
      ...deps, owner: OWNER, checkOff: () => true,
      fetchFactById: async () => ({ id: 'x', encryptedBlob: '0xaa', isActive: true }),
      decryptBlob: () => JSON.stringify({ id: 'x', text: PIZZA, type: 'claim', source: 'user', schema_version: '1.0', created_at: '2026-01-01T00:00:00Z', pin_status: 'pinned' }),
    } as never);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(String(result.forgotten_check), /cannot be read/);
  }],
  ['a failed vault read does not become an empty digest', async () => {
    await assert.rejects(() => fetchAllActiveClaims('o', 'a', KEY, 10, {
      searchSubgraphBroadened: async () => { throw new Error('subgraph read failed'); },
      decryptFromHex: () => '',
    }, { info: () => {}, warn: () => {} }), /read failed/);
  }],
];

let failed = 0;
for (const [name, run] of tests) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 400) : err}`);
  }
}
process.exit(failed ? 1 : 0);
