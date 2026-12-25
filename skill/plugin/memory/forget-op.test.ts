/**
 * The plugin's forget against a fake vault, with the real core (#934).
 * Run with: npx tsx memory/forget-op.test.ts
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createForgetOp, guardCuration, type ForgetOpDeps } from './forget-op.js';
import { ForgottenList } from '../forget/guard.js';
import { RecentWrites } from '../forget/recent-writes.js';
import { pinConfirmations } from './pin-confirm.js';
import { createChatGate } from '../chat-groups/gate.js';
import { createMemoryForgetTool } from './tools.js';
import type { FactPayload } from '../subgraph/subgraph-store.js';

// A forget also cleans the decision log: never the developer's own one.
process.env.TOTALRECLAW_STATE_DIR = mkdtempSync(join(tmpdir(), 'tr-forget-test-'));
const core = createRequire(import.meta.url)('@totalreclaw/core');
const ownNotes = createRequire(import.meta.url)('../../../tests/parity/fixtures/forget-own-notes-v1.json');
const OWNER = `0x${'ab'.repeat(20)}`;
const SCUBA = 'User wants to get a scuba diving certification';
const PIZZA = "User's favourite pizza topping is mushroom";

const hex = (s: string) => Buffer.from(s, 'utf8').toString('hex');
const unhex = (h: string) => Buffer.from(h.replace(/^0x/, ''), 'hex').toString('utf8');

function vault() {
  const rows = new Map<string, { blob: string; active: boolean }>();
  const sends: FactPayload[][] = [];
  const state = { failRead: false };
  const add = (text: string, extra: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const blob = {
      id, text, type: 'claim', source: 'user', schema_version: '1.0',
      created_at: '2026-03-01T10:00:00.000Z', ...extra,
    };
    rows.set(id, { blob: hex(JSON.stringify(blob)), active: true });
    return id;
  };
  const row = (id: string) => ({ id, encryptedBlob: rows.get(id)!.blob, createdAt: '1780000000' });
  const deps: ForgetOpDeps = {
    owner: OWNER,
    core,
    crypto: {
      decryptBlob: unhex,
      decryptEmbedding: () => [],
      encryptBlob: hex,
      encryptEmbedding: () => '',
      embed: async () => [],
      lshHash: () => [],
      wordIndices: () => [],
      fingerprint: (t) => hex(t),
      cosine: () => 0,
      newId: randomUUID,
    },
    readPage: async (after) => {
      if (state.failRead) throw new Error('down');
      return [...rows.keys()].filter((i) => rows.get(i)!.active && i > (after ?? '')).sort().map(row);
    },
    lookup: async (id) => {
      const r = rows.get(id);
      return r ? { isActive: r.active, encryptedBlob: r.blob } : null;
    },
    submit: async (payloads) => {
      sends.push(payloads);
      for (const p of payloads) {
        if (p.decayScore === 0) {
          const r = rows.get(p.id);
          if (r) r.active = false;
        } else rows.set(p.id, { blob: p.encryptedBlob, active: true });
      }
      return { success: true, txHash: '0x1' };
    },
    isQuotaError: () => false,
  };
  const texts = () => [...rows.values()].filter((r) => r.active).map((r) => JSON.parse(unhex(r.blob)).text).sort();
  return { rows, sends, state, add, deps, texts };
}

const tests: Array<[string, () => Promise<void>]> = [
  ['removes copies and cleans a summary in one batch', async () => {
    const v = vault();
    const target = v.add(SCUBA);
    v.add(`${SCUBA}.`);
    v.add(PIZZA);
    v.add(`Planned a trip budget. ${SCUBA}.`, {
      type: 'summary', source: 'derived', metadata: { subtype: 'session_crystal', session_id: 's1' },
    });
    const out = await createForgetOp()(v.deps, target);
    assert.equal(out.deleted, true, JSON.stringify(out));
    assert.equal(out.complete, true, JSON.stringify(out));
    assert.equal(v.sends.length, 1);
    assert.deepEqual(v.texts(), ['Planned a trip budget.', PIZZA].sort());
    assert.ok(v.sends[0].every((p) => p.source !== 'mcp_forget' && p.agentId !== 'mcp-server'));
    assert.ok(v.sends[0].filter((p) => p.decayScore > 0).every((p) => p.version === 4));
  }],
  ['a pinned memory needs a yes in a later user turn', async () => {
    const v = vault();
    const target = v.add(SCUBA, { pin_status: 'pinned' });
    const forget = createForgetOp();
    const first = await forget(v.deps, target);
    assert.equal(first.confirmation_required, 'pinned_forget');
    assert.ok(!JSON.stringify(first).includes(ownNotes.own_notes), JSON.stringify(first));
    const sameTurn = await forget(v.deps, target, first.confirm_token);
    assert.equal(sameTurn.confirmation_required, 'pinned_forget');
    assert.equal(v.sends.length, 0);
    pinConfirmations.noteUserTurn();
    const realNow = Date.now;
    Date.now = () => realNow() + 10_000;
    try {
      const out = await forget(v.deps, target, sameTurn.confirm_token);
      assert.equal(out.deleted, true, JSON.stringify(out));
    } finally {
      Date.now = realNow;
    }
  }],
  ['an unknown id and another account change nothing', async () => {
    const v = vault();
    v.add(SCUBA);
    const forget = createForgetOp();
    assert.equal((await forget(v.deps, randomUUID())).not_found, true);
    const foreign = await forget(v.deps, `0x${'cd'.repeat(20)}:${randomUUID()}`);
    assert.equal(foreign.deleted, false);
    assert.equal(v.sends.length, 0);
  }],
  ['a failed vault read removes nothing', async () => {
    const v = vault();
    const target = v.add(SCUBA);
    v.state.failRead = true;
    const out = await createForgetOp()(v.deps, target);
    assert.equal(out.deleted, false);
    assert.equal(out.reason, 'reads_unavailable');
    assert.equal(v.sends.length, 0);
  }],
];

tests.push(['the sweep is sent as one operation, never split', async () => {
  const source = readFileSync(new URL('./forget-deps.ts', import.meta.url), 'utf8');
  assert.match(source, /\{ atomic: true, beforeSend \}/);
}]);

tests.push(['what one account forgot is not listed for another', async () => {
  const forget = createForgetOp();
  const a = vault();
  const target = a.add(SCUBA);
  await forget(a.deps, target);
  const b = vault();
  b.deps.owner = `0x${'cd'.repeat(20)}`;
  // Listed ids may be swept again; an id the second account never had is not one.
  const out = await forget(b.deps, target);
  assert.equal(out.not_found, true, JSON.stringify(out));
}]);

tests.push(['pin and retype hand over their rows before they submit', async () => {
  for (const file of ['pin.ts', 'retype-setscope.ts']) {
    assert.match(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'), /deps\.sending\?\.\(\[tombstonePayload, newPayload\]\);[\s\S]*deps\.submitBatch\(payloads\)/);
  }
}]);

tests.push(['the message hook counts the turn, the agent run does not', async () => {
  const source = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  assert.match(source, /pinConfirmations\.noteUserTurn\(`\$\{channel\}\\n\$\{author\}`, sessionKey\);/);
  assert.equal(source.match(/noteUserTurn/g)?.length, 1);
}]);

tests.push(['the rows of a pin or retype are listed while they are sent and known afterwards', async () => {
  const writes = new RecentWrites();
  const at = new Date().toISOString();
  let during: string[] = [];
  const deps = guardCuration({
    owner: OWNER, fetchFactById: async () => 'row',
    submitBatch: async (_payloads: Buffer[], beforeSend?: () => void) => {
      beforeSend?.();
      during = writes.pendingFor(OWNER).map((r) => r.id);
      return { success: true };
    },
  }, writes);
  await deps.fetchFactById('old');
  deps.sending!([
    { id: 'old', timestamp: at, encryptedBlob: '00', decayScore: 0 },
    { id: 'new', timestamp: at, encryptedBlob: hex('x'), decayScore: 1 },
  ] as FactPayload[]);
  await deps.submitBatch([]);
  assert.deepEqual(during, ['new']);
  assert.equal(writes.isTombstoned(OWNER, 'old'), true);
  assert.deepEqual(writes.entriesFor(OWNER).map((r) => r.id), ['new']);
  await assert.rejects(deps.fetchFactById('old') as Promise<unknown>, /forgotten or replaced/);
}]);

tests.push(['a pin or retype does not write a forgotten text back', async () => {
  const list = new ForgottenList();
  const forget = createForgetOp(list, new RecentWrites());
  const v = vault();
  await forget(v.deps, v.add(SCUBA));
  let sent = 0;
  const deps = guardCuration({
    owner: OWNER,
    encryptBlob: hex,
    fetchFactById: async () => 'row',
    submitBatch: async () => { sent++; return { success: true }; },
  }, new RecentWrites(), list);
  deps.encryptBlob!(JSON.stringify({ id: 'n', text: SCUBA, type: 'claim' }));
  await assert.rejects(deps.submitBatch([]) as Promise<unknown>, /forgotten or replaced/);
  await deps.fetchFactById('other');
  deps.encryptBlob!(JSON.stringify({ id: 'm', text: PIZZA, type: 'claim' }));
  await deps.submitBatch([]);
  assert.equal(sent, 1);
}]);

tests.push(['a pin or retype checks the saved list too', async () => {
  const saved = new ForgottenList();
  saved.add({ id: 'x', text: SCUBA });
  const deps = guardCuration({
    owner: OWNER, encryptBlob: hex, fetchFactById: async () => 'row', submitBatch: async () => null,
  }, new RecentWrites(), saved);
  deps.encryptBlob!(JSON.stringify({ id: 'n', text: SCUBA, type: 'claim' }));
  await assert.rejects(deps.submitBatch([]) as Promise<unknown>, /forgotten or replaced/);
}]);

tests.push(['a pin or retype checks the list at the send', async () => {
  const saved = new ForgottenList();
  let sent = 0;
  const deps = guardCuration({
    owner: OWNER,
    encryptBlob: hex,
    fetchFactById: async () => 'row',
    submitBatch: async (_payloads: Buffer[], beforeSend?: () => void) => {
      saved.add({ id: 'x', text: SCUBA });
      beforeSend?.();
      sent++;
      return null;
    },
  }, new RecentWrites(), saved);
  deps.encryptBlob!(JSON.stringify({ id: 'n', text: SCUBA, type: 'claim' }));
  await assert.rejects(deps.submitBatch([]) as Promise<unknown>, /forgotten or replaced/);
  assert.equal(sent, 0);
}]);

tests.push(['a yes counts only after a later message of the same speaker', async () => {
  const v = vault();
  const target = v.add(SCUBA, { pin_status: 'pinned' });
  const forget = createForgetOp();
  const realNow = Date.now;
  let ahead = 0; // each step 10 s after the last one: a token needs 5
  const later = async <T>(run: () => Promise<T>) => {
    const offset = (ahead += 10_000);
    Date.now = () => realNow() + offset;
    try { return await run(); } finally { Date.now = realNow; }
  };
  pinConfirmations.noteUserTurn('chat\nalice');
  const asked = await forget(v.deps, target);
  pinConfirmations.noteUserTurn('chat\nbob');
  const afterStranger = await later(() => forget(v.deps, target, asked.confirm_token));
  assert.equal(afterStranger.confirmation_required, 'pinned_forget', JSON.stringify(afterStranger));
  // The new token is still alice's question, not bob's.
  pinConfirmations.noteUserTurn('chat\nbob');
  const again = await later(() => forget(v.deps, target, afterStranger.confirm_token));
  assert.equal(again.confirmation_required, 'pinned_forget', JSON.stringify(again));
  assert.equal(v.sends.length, 0);
  pinConfirmations.noteUserTurn('chat\nalice');
  const out = await later(() => forget(v.deps, target, again.confirm_token));
  assert.equal(out.deleted, true, JSON.stringify(out));
}]);

tests.push(['through the guarded memory_forget, only the chat that asked gives the yes', async () => {
  const v = vault();
  const target = v.add(SCUBA, { pin_status: 'pinned' });
  const op = createForgetOp();
  const gate = createChatGate({ dir: '/nonexistent', log: () => {}, entry: async () => undefined });
  gate.tool = async () => ({ on: true }) as never;
  let tool!: { execute: (id: string, params: unknown) => Promise<unknown> };
  gate.guard({ registerTool: (factory: (ctx: unknown) => never) => { tool = factory({ sessionKey: 'chat:a' }); } })
    .registerTool(() => createMemoryForgetTool((id, token) => op(v.deps, id, token)) as never);
  const call = async (confirm_token?: string) => {
    const out = await tool.execute('c', { memory_id: target, confirm_token }) as { content: Array<{ text: string }> };
    return JSON.parse(out.content[0].text) as Record<string, any>;
  };
  const realNow = Date.now;
  let ahead = 100_000;
  const later = async <T>(run: () => Promise<T>) => {
    const offset = (ahead += 10_000);
    Date.now = () => realNow() + offset;
    try { return await run(); } finally { Date.now = realNow; }
  };
  pinConfirmations.noteUserTurn('web\n', 'chat:a');
  const asked = await call();
  pinConfirmations.noteUserTurn('web\n', 'chat:b');
  const elsewhere = await later(() => call(asked.confirm_token));
  assert.equal(elsewhere.confirmation_required, 'pinned_forget', JSON.stringify(elsewhere));
  assert.equal(v.sends.length, 0);
  pinConfirmations.noteUserTurn('web\n', 'chat:a');
  const out = await later(() => call(elsewhere.confirm_token));
  assert.equal(out.deleted, true, JSON.stringify(out));
}]);

tests.push(['a page that fails is read again with fewer rows', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  const sizes: number[] = [];
  const read = v.deps.readPage;
  const out = await createForgetOp()({
    ...v.deps,
    readPage: async (after, size) => {
      sizes.push(size);
      if (size > 100) throw new Error('too heavy');
      return read(after, size);
    },
  }, target);
  assert.equal(out.deleted, true, JSON.stringify(out));
  assert.deepEqual(sizes.slice(0, 2), [1000, 100]);
}]);

tests.push(['an unknown id is answered with what to do next', async () => {
  const out = await createForgetOp()(vault().deps, randomUUID());
  assert.match(String(out.next_step), /memory_search/);
}]);

tests.push(['a forget that worked, and a repeated one, name the agent own notes', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  const forget = createForgetOp();
  const first = await forget(v.deps, target);
  assert.ok(String(first.next_step).includes(`${ownNotes.removed_only} ${ownNotes.own_notes}`), JSON.stringify(first));
  const again = await createForgetOp()(v.deps, target);
  assert.ok(String(again.next_step).includes(ownNotes.own_notes), JSON.stringify(again));
}]);

tests.push(['an inactive memory: a replaced one may still be stored', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  v.rows.get(target)!.active = false;
  const out = await createForgetOp()(v.deps, target);
  assert.ok(String(out.next_step).includes(`${ownNotes.replaced} ${ownNotes.own_notes}`), JSON.stringify(out));
}]);

tests.push(['nothing removed: the answer does not name the agent own notes', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  v.state.failRead = true;
  const out = await createForgetOp()(v.deps, target);
  assert.ok(!String(out.next_step).includes(ownNotes.own_notes), JSON.stringify(out));
  const unknown = await createForgetOp()(vault().deps, randomUUID());
  assert.ok(!String(unknown.next_step).includes(ownNotes.own_notes), JSON.stringify(unknown));
}]);

tests.push(['the tool text passes next_step on only in some cases, and names the own notes', async () => {
  const relay = 'relay `next_step` when `similar`, `remaining` or `rewritten` is not empty, and do what it says about your own notes';
  const tool = createMemoryForgetTool(async () => ({}) as never) as unknown as { description: string };
  assert.ok(tool.description.includes(relay), tool.description);
  assert.ok(readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8').includes(relay));
}]);

tests.push(['a full forgotten list says how many entries left it', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  let dropped = 3;
  const out = await createForgetOp()({
    ...v.deps,
    listDropped: () => dropped,
    submit: async (payloads) => { dropped = 5; return v.deps.submit(payloads); },
  }, target);
  assert.equal(out.list_dropped, 2, JSON.stringify(out));
  assert.match(String(out.next_step), /2 oldest/);
}]);

tests.push(['entries that leave the list in the last save are told too', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  let dropped = 0;
  const out = await createForgetOp()({
    ...v.deps,
    listDropped: () => dropped,
    listSaved: () => { dropped = 1; return true; },
  }, target);
  assert.equal(out.list_dropped, 1, JSON.stringify(out));
}]);

tests.push(['an unsaved list is told, also when the forget is not complete', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  const whole = await createForgetOp()({ ...v.deps, listSaved: () => false }, target);
  assert.deepEqual([whole.complete, whole.reason, (whole as { list_saved?: boolean }).list_saved], [false, 'ledger', false]);

  const w = vault();
  const other = w.add(SCUBA);
  w.add(`${SCUBA} and to learn to sail a small boat this summer`); // stays, so not complete
  const part = await createForgetOp()({ ...w.deps, listSaved: () => false }, other);
  assert.equal(part.complete, false, JSON.stringify(part));
  assert.notEqual(part.reason, 'ledger');
  assert.equal((part as { list_saved?: boolean }).list_saved, false);
  assert.match(String(part.user_note), /could not be saved/);
}]);

tests.push(['a memory that ends in half an emoji is forgotten', async () => {
  const v = vault();
  const target = v.add(`${SCUBA} \ud83d`);
  v.add(PIZZA);
  const out = await createForgetOp()(v.deps, target);
  assert.equal(out.deleted, true, JSON.stringify(out));
  assert.equal(out.complete, true, JSON.stringify(out));
  assert.deepEqual(v.texts(), [PIZZA]);
}]);

let skipped = 0; // each step 10 s after the last one: a token needs 5
const later = async <T>(run: () => Promise<T>) => {
  const realNow = Date.now;
  const offset = (skipped += 10_000);
  Date.now = () => realNow() + offset;
  try { return await run(); } finally { Date.now = realNow; }
};

tests.push(['the question belongs to the one who asked, not to who writes during the lookup', async () => {
  const v = vault();
  const target = v.add(SCUBA, { pin_status: 'pinned' });
  const forget = createForgetOp();
  pinConfirmations.noteUserTurn('a\nalice');
  const asked = await forget({
    ...v.deps,
    lookup: async (id) => { pinConfirmations.noteUserTurn('b\nbob'); return v.deps.lookup(id); },
  }, target);
  pinConfirmations.noteUserTurn('b\nbob');
  const bobs = await later(() => forget(v.deps, target, asked.confirm_token));
  assert.equal(bobs.confirmation_required, 'pinned_forget', JSON.stringify(bobs));
  pinConfirmations.noteUserTurn('a\nalice');
  const out = await later(() => forget(v.deps, target, bobs.confirm_token));
  assert.equal(out.deleted, true, JSON.stringify(out));
}]);

tests.push(['a digest row in the vault is in the sent batch', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  const digest = v.add(`Likes: ${SCUBA}.`, { type: 'summary', source: 'derived', category: 'dig' });
  v.rows.set(digest, { blob: hex(JSON.stringify({ t: SCUBA, c: 'dig', i: 9, sa: 'x', ea: '2026-03-01T10:00:00Z' })), active: true });
  const out = await createForgetOp()(v.deps, target);
  assert.equal(out.complete, true, JSON.stringify(out));
  assert.ok(v.sends[0].some((p) => p.id === digest && p.decayScore === 0), 'digest not in the batch');
}]);

tests.push(['a pinned copy is not removed without a yes', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  const pinned = v.add(SCUBA, { pin_status: 'pinned' });
  const out = await createForgetOp()(v.deps, target);
  assert.equal(v.rows.get(pinned)!.active, true, JSON.stringify(out));
  assert.equal(out.complete, false, JSON.stringify(out));
  assert.ok(JSON.stringify(out.remaining).includes(pinned), JSON.stringify(out));
}]);

tests.push(['a batch has at most 30 calls, and the rest is listed', async () => {
  const v = vault();
  const target = v.add(SCUBA);
  for (let n = 0; n < 34; n++) v.add(SCUBA);
  const out = await createForgetOp()(v.deps, target);
  assert.ok(v.sends.every((batch) => batch.length <= 30), `${v.sends[0].length} calls`);
  assert.equal(out.complete, false, JSON.stringify(out));
  assert.equal(out.remaining_count, 35 - v.sends[0].length, String(out.remaining_count));
}]);

let failed = 0;
for (const [name, run] of tests) {
  try {
    await run();
    console.log(`ok - ${name}`);
  } catch (err) {
    failed++;
    console.log(`not ok - ${name}: ${err instanceof Error ? err.message.slice(0, 300) : err}`);
  }
}
process.exit(failed ? 1 : 0);
