/**
 * The import of our own export files.
 * Run with: `npx tsx import/import-own.test.ts`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TOO_LARGE } from '../billing/too-old.js';
import { toExportedFact, toFileContent, type ExportedFact } from '../cli/export-format.js';
import { SignInFailed } from '../billing/relay-login.js';
import { guardCore } from '../memory/forget-write-guard.js';
import { importOwnExport, type NewRecord, type OwnImportDeps, type SendResult } from './import-own.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'import-own-'));
const stateDir = path.join(dir, 'state');
fs.mkdirSync(path.join(stateDir, 'exports'), { recursive: true });

const fact = (n: number, over: Record<string, unknown> = {}): ExportedFact => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  text: `User keeps bees on roof number ${n}`,
  type: 'claim',
  importance: 6,
  created_at: '2026-05-04T10:00:00.000Z',
  metadata: {},
  ...over,
} as ExportedFact);

const write = (name: string, facts: ExportedFact[]): string => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, toFileContent(facts, { unreadable: 0, changed: false, forgottenLeftOut: 0 }, 'json', new Date()));
  return file;
};

interface World {
  deps: OwnImportDeps;
  records: NewRecord[];
  sends: number;
  stored: string[];
}

let worlds = 0;
function world(over: Partial<OwnImportDeps> = {}, forgotten: Array<{ id: string; text: string }> = []): World {
  const w = { records: [] as NewRecord[], sends: 0, stored: [] as string[] } as World;
  // The wait after a last send passes at once: its own test counts it.
  let waited = 0;
  w.deps = {
    now: () => Date.now() + waited,
    sleep: async (ms) => { waited += ms; },
    core: guardCore() as unknown as OwnImportDeps['core'],
    guard: guardCore(),
    stateDir,
    // A new one each time: the wait after the last send has its own tests.
    eoa: `0x${++worlds}`,
    plan: async () => ({ tier: 'free', limit: 250, used: 0 }),
    existing: async () => ({ facts: w.stored.map((text) => ({ text })), unreadable: 0 }),
    embed: async () => [1, 0, 0],
    forgotten: { entries: () => forgotten, remove: () => {} } as unknown as OwnImportDeps['forgotten'],
    payload: (r) => {
      w.records.push(r);
      return Buffer.from(r.text);
    },
    send: async (payloads, beforeSend) => {
      beforeSend();
      w.sends++;
      w.stored.push(...payloads.map((p) => p.toString()));
      return { success: true, txHash: '0x1' };
    },
    lock: () => ({ progress: () => {}, stillMine: () => true, release: () => {} }),
    cannotSave: () => undefined,
    say: () => {},
    ...over,
  };
  return w;
}

const yes = async (): Promise<boolean> => true;
const run = (w: World, file: string, args: Partial<Parameters<typeof importOwnExport>[1]> = { confirm: yes }) =>
  importOwnExport(w.deps, { path: file, ...args });

const many = Array.from({ length: 70 }, (_, i) => fact(i + 1));
const manyFile = write('many.json', many);

// A key name is read with its value; an id is not read with the text.
{
  const found = await run(world(), write('key.json', [fact(1, { metadata: { 'my bank PIN code': '4821' } })]), {});
  assert.equal(found.sensitive_left_out, 1);
  const id = await run(world(), write('id.json', [fact(1, { text: 'My bank PIN code', metadata: { session_id: '4821' } })]), {});
  assert.equal(id.sensitive_left_out, 0);
  const named = await run(world(), write('agent.json', [fact(1, { text: 'My bank PIN code', agent_name: '4821' })]), {});
  assert.equal(named.sensitive_left_out, 1);
}

// Rule 15: a run soon after a send waits; the preview says so and does not.
{
  let now = Date.parse('2026-10-01T00:00:00Z');
  let slept = 0;
  const said: string[] = [];
  const w = world({ now: () => now, sleep: async (ms) => { slept += ms; now += ms; }, say: (l) => said.push(l) });
  const file = path.join(stateDir, `import-last-send-${w.deps.eoa}`);
  await run(w, manyFile);
  assert.equal(fs.readFileSync(file, 'utf8'), String(now), 'the time of the last send');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(slept, 0);
  now += 20_000;
  // The index does not show the last run yet.
  w.deps.existing = async () => ({ facts: [], unreadable: 0 });
  const preview = await run(w, manyFile, {});
  assert.equal(slept, 0, 'the preview does not wait');
  assert.equal(preview.preview, true);
  const again = await run(w, manyFile);
  assert.equal(slept, 40_000, 'the run waits until a minute has passed');
  assert.deepEqual([again.imported, said.filter((l) => l.startsWith('Waiting a moment')).length], [70, 1]);
  // A time in the future, or one that cannot be read: one minute, once.
  for (const bad of [String(now + 10 ** 9), 'x']) {
    fs.writeFileSync(file, bad);
    slept = 0;
    await run(world({ ...w.deps }), manyFile);
    assert.equal(slept, 60_000, bad);
  }
  // Some of it still to store: the preview carries the line, the result does not.
  fs.writeFileSync(file, String(now));
  const part = world({ eoa: w.deps.eoa, now: () => now, sleep: async (ms) => { now += ms; } });
  const line = 'Some memories of the last import may not be counted yet.';
  assert.ok((await run(part, manyFile, {})).notes!.includes(line));
  assert.ok(!(await run(part, manyFile)).notes!.includes(line));
}

// Any other program (the MCP server, Hermes, a second gateway) shows itself by the same file.
{
  let now = Date.parse('2026-10-01T00:00:00Z');
  const w = world({ now: () => ++now });
  const file = path.join(stateDir, `import-last-send-${w.deps.eoa}`);
  const send = w.deps.send;
  let written = '';
  w.deps.send = async (payloads, beforeSend) => {
    const result = await send(payloads, beforeSend);
    written = String(++now);
    fs.writeFileSync(file, written); // it begins to send
    return result;
  };
  const out = await run(w, manyFile);
  assert.equal(w.sends, 1, 'nothing more is sent');
  assert.equal(fs.readFileSync(file, 'utf8'), written, 'its time is not written over');
  assert.deepEqual([out.imported, out.not_stored, out.unconfirmed, out.complete], [w.stored.length, 0, 0, false]);
  assert.equal(out.not_yet_imported, 70 - w.stored.length);
  assert.match(out.message, /Another program is sending an import\./);

  // Before the first send: nothing leaves.
  const early = world({ now: () => ++now });
  early.deps.embed = async () => {
    fs.writeFileSync(path.join(stateDir, `import-last-send-${early.deps.eoa}`), String(++now));
    return [1, 0, 0];
  };
  const none = await run(early, manyFile);
  assert.deepEqual([early.sends, none.imported, none.not_yet_imported], [0, 0, 70]);
}

// The plan is read again after the question; an account that cannot be written to by then stops it.
{
  let reads = 0;
  const w = world({
    plan: async () => ({ tier: 'free', limit: 250, used: 0, ...(++reads > 1 ? { routingProblem: 'No route.' } : {}) }),
  });
  const out = await run(w, manyFile);
  assert.deepEqual([out.success, out.message, w.sends, reads], [false, 'No route.', 0, 2]);
}

// A busy answer while the receipt is awaited: that part is not sent again, and the rest goes on.
{
  let slept = 0;
  const w = world({ sleep: async (ms) => { slept += ms; } });
  const send = w.deps.send;
  let calls = 0;
  const handed: string[] = [];
  let unsure = 0;
  w.deps.send = async (payloads, beforeSend) => {
    handed.push(...payloads.map((p) => p.toString()));
    if (++calls !== 1) return send(payloads, beforeSend);
    beforeSend();
    unsure = payloads.length;
    // A memory of a later part is saved while the run waits.
    w.stored.push(many.at(-1)!.text);
    return { success: false, txHash: '', unsure: payloads, stored: [], busyForS: 1800 } as never;
  };
  const out = await run(w, manyFile);
  assert.deepEqual([out.imported, out.unconfirmed, out.already_in_your_account], [69 - unsure, unsure, 1]);
  assert.equal(new Set(handed).size, handed.length, 'nothing is sent twice');
  assert.ok(!handed.includes(many.at(-1)!.text), 'what was saved meanwhile is not sent');
  assert.equal(slept, 1_800_000);
  assert.ok(out.message!.startsWith(
    `${69 - unsure} memories imported. ${unsure} were sent and are not confirmed: they may be stored.`,
  ), out.message);
}

// Two in a row end the run.
{
  const w = world({ sleep: async () => {} });
  w.deps.send = async (payloads, beforeSend) => {
    beforeSend();
    w.sends++;
    return { success: false, txHash: '', unsure: payloads, stored: [], busyForS: 1800 } as never;
  };
  const out = await run(w, manyFile);
  assert.deepEqual([w.sends, out.imported, out.finished], [2, 0, false]);
  assert.match(out.message!, /did not confirm the last writes/);
}

// A busy service: the run says when it goes on, waits that long and goes on. No real waiting.
{
  let now = Date.parse('2026-10-01T00:00:00Z');
  let slept = 0;
  const said: string[] = [];
  let beats = 0;
  const w = world({
    now: () => now,
    sleep: async (ms) => { slept += ms; now += ms; },
    say: (l) => said.push(l),
    lock: () => ({ progress: () => { beats++; }, stillMine: () => true, release: () => {} }),
  });
  const send = w.deps.send;
  let calls = 0;
  w.deps.send = async (payloads, beforeSend) => {
    // The second part meets a busy service twice.
    if (++calls === 2 || calls === 3) {
      beforeSend();
      throw new Error('Group failed', { cause: Object.assign(new Error('Relay returned HTTP 429'), { busyForS: 1800, userOpNotSent: true }) });
    }
    return send(payloads, beforeSend);
  };
  beats = 0;
  const out = await run(w, manyFile);
  assert.deepEqual([out.imported, out.not_stored, out.unconfirmed, out.complete], [70, 0, 0, true]);
  assert.equal(new Set(w.stored).size, w.stored.length, 'nothing twice');
  assert.equal(slept, 2 * 1_800_000);
  assert.ok(beats > 2 * 300, 'the claim stays alive through the wait');
  const line = said.find((l) => l.startsWith('The service is busy.'))!;
  assert.match(line, /\d+ of 70 memories are stored; the import goes on by itself in about 30 minutes\./);
  assert.match(line, /Ctrl-C stops it: run the same import again to go on\./);
}

// Nothing is written without a yes.
{
  const w = world();
  const preview = await run(w, manyFile, {});
  assert.equal(preview.preview, true);
  assert.equal(preview.to_import, 70);
  assert.equal(w.sends, 0);
  assert.match(preview.message, /their own terminal/);
  assert.deepEqual(preview.summary, [
    '70 memories in the file, 0 already in your account.',
    'To import: 70; this uses 70 of your monthly limit (0 of 250 used).',
    'The file marks 0 as pinned, 0 as directives and 0 as said by you.',
    'Left out: 0 you forgot, 0 with sensitive data, 0 that read like a wish to forget something, 0 already there, with other details.',
  ]);
  const declined = await run(w, manyFile, { confirm: async () => false });
  assert.equal(declined.message, 'Nothing was imported.');
  assert.equal(w.sends, 0);
  let asked = '';
  await run(w, write('marked.json', [fact(1, { pinned: true, type: 'directive', source: 'user' }), fact(2, { text: 'My card number is 4111 1111 1111 1111' })]),
    { confirm: async (q) => { asked = q; return false; } });
  assert.match(asked, /The file marks 1 as pinned, 1 as directives and 1 as said by you\./);
  assert.match(asked, /Left out: 0 you forgot, 1 with sensitive data \(entry 2\), 0 that read/);
  assert.match(asked, /To import: 1; this uses 1 of your monthly limit/);
  const dry = await run(w, manyFile, { confirm: yes, dryRun: true });
  assert.equal(dry.preview, true);
  assert.equal(w.sends, 0);
}

// Every field comes back, batches are full, and a second run finds nothing new.
{
  const w = world();
  const first = await run(w, manyFile);
  assert.deepEqual([first.imported, first.complete, first.finished, w.sends], [70, true, true, 3]);
  const again = await run(w, manyFile);
  assert.deepEqual([again.imported, again.complete], [0, true]);
  assert.match(again.message, /nothing new to import/);

  const full = fact(1, {
    type: 'preference', source: 'user', scope: 'work', reasoning: 'it saves time', pinned: true,
    entities: [{ name: 'Ada', type: 'person' }, { name: 'x', type: 'river' }], session_id: 's1', agent_name: 'Bo',
  });
  const one = world();
  const res = await run(one, write('full.json', [full]));
  assert.equal(res.imported, 1);
  const blob = JSON.parse(one.records[0].blob) as Record<string, unknown>;
  assert.equal(blob.type, 'preference');
  assert.equal(blob.created_at, '2026-05-04T10:00:00.000Z');
  assert.notEqual(blob.id, full.id);
  assert.deepEqual(
    [blob.source, blob.scope, blob.reasoning, blob.pin_status, blob.agent_name, blob.importance, blob.metadata],
    ['user', 'work', 'it saves time', 'pinned', 'Bo', 6, { session_id: 's1' }],
  );
  assert.deepEqual(one.records[0].entityNames, ['Ada']);
}

// Forgotten: a number only. Sensitive: never quoted, stored only when named.
{
  const file = write('left.json', [
    fact(1),
    fact(2, { text: 'User is allergic to walnuts' }),
    fact(3, { text: 'My card number is 4111 1111 1111 1111' }),
  ]);
  const gone = [{ id: 'f1', text: 'User is allergic to walnuts' }];
  const w = world({}, gone);
  const preview = await run(w, file, {});
  assert.equal(preview.forgotten_left_out, 1);
  assert.equal(preview.sensitive_left_out, 1);
  assert.doesNotMatch(JSON.stringify(preview), /walnut|4111/);
  const res = await run(w, file);
  assert.deepEqual([res.imported, res.complete, res.finished], [1, false, true]);
  assert.match(res.message, /Finished\. 2 were left out: 1 you forgot, 1 with sensitive data \(entry 3\)\. Importing again does not change this\./);
  assert.match(res.message, /tell the agent to remember it/);
  assert.doesNotMatch(JSON.stringify(res), /walnut|4111/);
  // Named: asked again, with the count; a no there imports nothing.
  const questions: string[] = [];
  const no = await run(w, file, { includeSensitive: [3], confirm: async (q) => questions.push(q) === 1 });
  assert.equal(no.message, 'Nothing was imported.');
  assert.match(questions[1], /^1 memory with sensitive data will be stored too \(entry 3\)\./);
  const named = await run(w, file, { includeSensitive: [3], confirm: yes });
  assert.equal(named.imported, 1);
}

// A list of forgotten memories that cannot be read: nothing is imported.
{
  const w = world({ forgotten: { entries: () => [], unreadable: true } as unknown as OwnImportDeps['forgotten'] });
  const res = await run(w, manyFile);
  assert.equal(res.error, 'forgotten_list_unreadable');
  assert.equal(w.sends, 0);
}

// Not confirmed is never complete.
for (const send of [
  async (_p: Buffer[], beforeSend: () => void): Promise<SendResult> => {
    beforeSend();
    throw new Error('request timed out');
  },
  async (p: Buffer[], beforeSend: () => void): Promise<SendResult> => {
    beforeSend();
    return { success: false, txHash: '', errors: ['receipt.success=false'], stored: [], unsure: p };
  },
]) {
  const res = await run(world({ send }), manyFile);
  assert.deepEqual([res.imported, res.unconfirmed, res.complete, res.finished], [0, 30, false, false]);
  assert.match(res.message, /not confirmed/);
  assert.match(res.message, /Keep the file.*import it again\./);
}

// A sign-in that fails on a batch says why, though the store wraps it.
{
  const refusal = new SignInFailed('TotalReclaw sign-in was refused (test).');
  for (const lists of [{}, { stored: [], unsure: [], refused: [] as Buffer[] }]) {
    const w = world({
      send: async (payloads) => {
        const listed = 'refused' in lists ? { ...lists, unsure: [], stored: payloads.slice(0, 1) } : {};
        throw Object.assign(new Error('batch failed', { cause: refusal }), listed);
      },
    });
    const res = await run(w, manyFile);
    assert.match(res.message, /sign-in was refused \(test\)/, res.message);
  }
}

// One memory the relay refuses does not cost its batch or the rest of the file.
{
  const w = world({
    send: async (payloads, beforeSend) => {
      beforeSend();
      return payloads.length === 30
        ? { success: false, txHash: '0x1', errors: [TOO_LARGE], stored: payloads.slice(1), unsure: [], refused: payloads.slice(0, 1) }
        : { success: true, txHash: '0x1' };
    },
  });
  const res = await run(w, write('thirty.json', many.slice(0, 30)));
  assert.deepEqual([res.imported, res.cannot_be_stored, res.complete, res.finished], [29, 1, false, true]);
  // Alone in its file it ends too.
  const alone = world({ send: async (_p, beforeSend) => { beforeSend(); throw new Error(TOO_LARGE); } });
  const single = await run(alone, write('one.json', [fact(1)]));
  assert.deepEqual([single.cannot_be_stored, single.finished, single.success], [1, true, false]);
}

// One refused beside another failure: only the refused one cannot be stored, the rest is not stored.
{
  const w = world({
    send: async (payloads, beforeSend) => {
      beforeSend();
      throw Object.assign(new Error(`${TOO_LARGE}; sponsor answered 503`), { stored: [], unsure: [], refused: payloads.slice(0, 1) });
    },
  });
  const res = await run(w, write('thirty.json', many.slice(0, 30)));
  assert.deepEqual([res.cannot_be_stored, res.not_stored, res.unconfirmed, res.finished], [1, 29, 0, false], res.message);
  // Refused by the bundler as a whole: nothing was sent, so nothing is "not confirmed".
  const off = world({
    send: async (_p, beforeSend) => {
      beforeSend();
      throw Object.assign(new Error('paymaster said no'), { stored: [], unsure: [], refused: [], userOpNotSent: true });
    },
  });
  const none = await run(off, write('thirty.json', many.slice(0, 30)));
  assert.deepEqual([none.not_stored, none.unconfirmed, none.cannot_be_stored], [30, 0, 0], none.message);
}

// The sensitive check reads all free text of one memory together.
{
  for (const more of [{ metadata: { key_outcomes: ['4821'] } }, { entities: [{ name: '4821', type: 'concept' }] }]) {
    const split = write('split.json', [fact(1, { text: 'My PIN code', type: 'summary', agent_name: 'helper', ...more })]);
    const res = await run(world(), split, {});
    assert.equal(res.sensitive_left_out, 1, `${JSON.stringify(more)}: ${JSON.stringify(res)}`);
  }
}

// The account changed while it was read: read once more, then a note.
{
  let reads = 0;
  const w = world({ existing: async () => ({ facts: [], unreadable: 0, changed: ++reads > 0 }) });
  const res = await run(w, manyFile, {});
  assert.equal(reads, 2);
  assert.match(JSON.stringify(res.notes), /changed while they were read/);
  let once = 0;
  const settled = world({ existing: async () => ({ facts: [], unreadable: 0, changed: once++ === 0 }) });
  assert.doesNotMatch(JSON.stringify((await run(settled, manyFile, {})).notes), /changed while/);
}

// The service takes nothing: the run stops and the file is kept.
{
  let down = false;
  let sends = 0;
  const w = world({
    send: async (_p, beforeSend) => { beforeSend(); sends++; down = true; throw new Error(TOO_LARGE); },
    cannotSave: () => (down ? 'The service did not take what was sent.' : undefined),
  });
  const res = await run(w, manyFile);
  assert.deepEqual([sends, res.imported, res.finished], [1, 0, false]);
  assert.match(res.message, /Keep the file.*import it again\./);
}

// The search model does not load.
{
  const w = world({ embed: async () => { throw new Error('no model'); } });
  const res = await run(w, manyFile);
  assert.deepEqual([res.error, res.imported, res.finished, w.sends], ['model_not_loaded', 0, false, 0]);
  assert.match(res.message, /Nothing is lost: keep the file/);
}

// One text the model cannot take costs only itself.
{
  const w = world({ embed: async (t) => { if (t.endsWith('number 2')) throw new Error('bad input'); return [1, 0, 0]; } });
  const res = await run(w, manyFile);
  assert.deepEqual([res.imported, res.cannot_be_stored, res.finished], [69, 1, true]);
}

// Plan and limit.
{
  const unknown = await run(world({ plan: async () => ({ tier: 'free' }) }), manyFile);
  assert.equal(unknown.error, 'limit_unknown');
  const w = world({ plan: async () => ({ tier: 'free', limit: 250, used: 240 }) });
  const res = await run(w, manyFile);
  assert.deepEqual([res.imported, res.not_yet_imported, res.complete, res.finished], [10, 60, false, false]);
  assert.match(res.message, /60 do not fit/);
}

// Of the state folder only our exports are read.
{
  fs.writeFileSync(path.join(stateDir, 'credentials.json'), '{}');
  assert.equal((await run(world(), path.join(stateDir, 'credentials.json'))).error, 'file_not_allowed');
  const own = path.join(stateDir, 'exports', 'totalreclaw-memories-x.json');
  fs.copyFileSync(manyFile, own);
  assert.equal((await run(world(), own)).imported, 70);
}

// The same is text and type; a summary also its content, an episode also its day.
// Each file is imported twice: the second run stores nothing.
{
  const summary = (n: number, told: string) =>
    fact(n, { text: 'Trip planning', type: 'summary', metadata: { session_summary: told } });
  const day = (n: number, at: string | undefined) =>
    fact(n, { text: 'Went for a swim', type: 'episode', created_at: at });
  const file = write('same.json', [
    summary(1, 'Booked the train'), summary(2, 'Chose the hotel'), summary(3, 'Booked the train'),
    day(4, '2026-05-04T10:00:00.000Z'), day(5, '2026-05-05T10:00:00.000Z'), day(6, undefined),
    fact(7, { text: 'Trip planning' }),
    fact(8, { text: 'Trip planning', pinned: true }),
    fact(9, { text: 'Trip planning', scope: 'unspecified', source: 'user' }),
    fact(10, { text: 'Trip planning', type: undefined }),
    fact(11, { text: 'Trip planning', reasoning: 'r'.repeat(400) }),
  ]);
  const w = world();
  const records = w.records;
  w.deps.existing = async () => ({
    facts: records.filter((r) => w.stored.includes(r.text)).map((r) => toExportedFact(r.id, r.blob, '') as ExportedFact),
    unreadable: 0,
  });
  const sum = (r: Record<string, unknown>): number =>
    ['imported', 'already_in_your_account', 'repeated_in_file', 'other_details']
      .reduce((n, k) => n + (r[k] as number), 0);
  const res = await run(w, file);
  assert.deepEqual(
    [res.imported, res.repeated_in_file, res.other_details, res.complete, res.finished, sum(res)],
    [5, 4, 2, false, true, 11], res.message,
  );
  assert.match(res.message, /2 already there, with other details/);
  w.stored.splice(0, w.stored.length, ...records.map((r) => r.text));
  const sends = w.sends;
  const again = await run(w, file);
  assert.deepEqual([again.imported, w.sends, sum(again)], [0, sends, 11], again.message);
}

// A copy counts as repeated only when the first one is stored.
{
  const file = write('first.json', [fact(1), fact(1, { pinned: true }), fact(1)]);
  // The first is refused: the next is tried in its place.
  let n = 0;
  const w = world({
    send: async (_p, beforeSend) => {
      beforeSend();
      if (n++ === 0) throw new Error(TOO_LARGE);
      return { success: true, txHash: '0x1' };
    },
  });
  const res = await run(w, file);
  assert.deepEqual(
    [res.imported, res.cannot_be_stored, res.repeated_in_file, res.other_details], [1, 1, 1, 0],
    res.message,
  );
  // Not sent at all: the copies wait with it.
  const down = world({ send: async () => { throw new Error('no connection'); } });
  const waits = await run(down, file);
  assert.deepEqual([waits.not_stored, waits.not_yet_imported, waits.repeated_in_file], [1, 2, 0], waits.message);
  // An expired copy does not stand for the next one.
  const old = await run(world(), write('old.json', [fact(1, { expires_at: '2020-01-01T00:00:00Z' }), fact(1)]));
  assert.deepEqual([old.imported, old.repeated_in_file], [1, 0], old.message);
}

// A wish to forget is its own reason, also with nothing forgotten.
{
  const file = write('wish.json', [fact(1), fact(2, { text: 'User asked the assistant to forget that Ines proposed PgBouncer' })]);
  const res = await run(world(), file, { confirm: yes, includeSensitive: [2] });
  assert.deepEqual([res.imported, res.forget_wish_left_out, res.forgotten_left_out, res.complete, res.finished], [1, 1, 0, false, true]);
  assert.match(res.message, /1 that read like a wish to forget something \(entry 2\)/);
  assert.doesNotMatch(res.message, /you forgot|remember it/);
  assert.doesNotMatch(JSON.stringify(res), /PgBouncer/);
}

// The table that the three clients run: each file imported twice.
{
  interface Case {
    name: string;
    entries: Array<Record<string, unknown>>;
    account?: Array<Record<string, unknown>>;
    forgotten?: string[];
    expect: Record<string, unknown>;
    expect_turned?: Record<string, unknown>;
  }
  const table = JSON.parse(
    fs.readFileSync(new URL('../../../tests/parity/fixtures/own-import-same-v1.json', import.meta.url), 'utf8'),
  ) as { cases: Case[] };
  const long: Record<string, unknown> = {
    LONG: 'zzz '.repeat(30_000),
    REASON: 'because of the sound '.repeat(40),
    TWELVE: Array.from({ length: 12 }, (_, i) => ({ name: `Name ${i}`, type: 'person' })),
  };
  const spelled = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value), (_k, v) => (typeof v === 'string' && v in long ? long[v] : v));
  for (const c of table.cases) {
    for (const [order, expect] of [['as written', c.expect], ['turned', c.expect_turned]] as const) {
      if (!expect) continue;
      const entries = c.entries.map((e, i) => ({ id: `id-${i}`, ...(spelled(e) as object) }));
      if (order === 'turned') entries.reverse();
      const file = path.join(dir, 'case.json');
      fs.writeFileSync(file, JSON.stringify({ format: 'totalreclaw-export', version: 1, facts: entries }));
      const w = world({}, (c.forgotten ?? []).map((text, i) => ({ id: `f-${i}`, text })));
      const stored: ExportedFact[] = [];
      let built: NewRecord[] = [];
      w.deps.payload = (r) => {
        built.push(r);
        return Buffer.from(r.blob);
      };
      w.deps.existing = async () => ({ facts: [...((c.account ?? []) as unknown as ExportedFact[]), ...stored], unreadable: 0 });
      w.deps.send = async (payloads, beforeSend) => {
        beforeSend();
        // As the store: one record too large to send is set aside.
        const good = payloads.filter((p) => p.length <= 100_000);
        for (const p of good) {
          const r = built.find((b) => b.blob === p.toString())!;
          stored.push(toExportedFact(r.id, r.blob, '') as ExportedFact);
        }
        built = [];
        return good.length === payloads.length
          ? { success: true, txHash: '0x1' }
          : { success: false, txHash: '0x1', errors: [TOO_LARGE], stored: good, unsure: [], refused: payloads.filter((b) => !good.includes(b)) };
      };
      const got = await run(w, file);
      const seen = Object.fromEntries(Object.keys(expect).map((k) =>
        [k, k === 'complete' || k === 'finished' ? got[k] : (got[k] ?? 0)]));
      assert.deepEqual(seen, expect, `${c.name} (${order}): ${got.message}`);
      const again = await run(w, file);
      assert.equal(again.imported, 0, `${c.name} (${order}), again: ${again.message}`);
    }
  }
}

// Only one import writes: the other one imports nothing.
{
  const w = world({ lock: () => null });
  const res = await run(w, manyFile);
  assert.deepEqual([res.error, res.imported, w.sends], ['already_running', 0, 0]);
}

// What another run stored while the question was open is not stored again.
{
  const w = world();
  const res = await run(w, manyFile, { confirm: async () => { w.stored.push(...many.map((f) => f.text)); return true; } });
  assert.deepEqual([res.imported, w.sends], [0, 0]);
  assert.match(res.message, /nothing new/);
}

// A forget during the wait for a send: that memory is not sent, also not as a repeat.
for (const at of ['first send', 'repeat'] as const) {
  const gone: Array<{ id: string; text: string }> = [];
  let forgot = false;
  const w = world({}, gone);
  const plain = w.deps.send;
  w.deps.send = async (payloads, beforeSend) => {
    const go = at === 'repeat' ? beforeSend.repeat : beforeSend;
    if (at === 'repeat') beforeSend();
    if (!forgot) {
      forgot = true;
      gone.push({ id: 'f1', text: 'User keeps bees on roof number 2' });
      // As the store does: its own words around the reason.
      try { go(); } catch (e) { throw new Error(`Batch failed: ${(e as Error).message}`); }
      assert.fail('the send went on');
    }
    return plain(payloads, beforeSend);
  };
  const res = await run(w, write('thirty.json', many.slice(0, 30)));
  assert.equal(res.finished, true, `${at}: ${res.message}`);
  assert.ok(!w.stored.includes('User keeps bees on roof number 2'), at);
  assert.equal(res.imported, w.stored.length);
}

// The list breaks during the run: it stops, and never says complete.
{
  const forgotten = { entries: () => [], cannotRead: false };
  const w = world({ forgotten: forgotten as unknown as OwnImportDeps['forgotten'] });
  const plain = w.deps.send;
  w.deps.send = async (payloads, beforeSend) => {
    const answer = await plain(payloads, beforeSend);
    forgotten.cannotRead = true;
    return answer;
  };
  const res = await run(w, manyFile);
  assert.deepEqual([res.imported, res.complete, res.finished, w.sends], [30, false, false, 1]);
  assert.match(res.message, /cannot be read any more.*wait a few minutes, and import it again\./);
}

// Ended with nothing stored: not a success.
{
  const forgotten = { entries: () => [], cannotRead: false };
  const w = world({ forgotten: forgotten as unknown as OwnImportDeps['forgotten'] });
  w.deps.send = async (_p, beforeSend) => {
    forgotten.cannotRead = true;
    beforeSend();
    assert.fail('the send went on');
  };
  const res = await run(w, manyFile);
  assert.deepEqual([res.success, res.imported, res.finished], [false, 0, false], res.message);
}

// A group sent without an answer, then the next one stopped or refused: nothing is sent again.
for (const then of ['forgotten', 'refused'] as const) {
  const gone: Array<{ id: string; text: string }> = [];
  const w = world({}, gone);
  const plain = w.deps.send;
  let first = true;
  w.deps.send = async (payloads, beforeSend) => {
    if (!first) return plain(payloads, beforeSend);
    first = false;
    beforeSend();
    const unsure = payloads.slice(0, 10);
    w.stored.push(...unsure.map((p) => p.toString()));
    if (then === 'forgotten') {
      gone.push({ id: 'f1', text: 'User keeps bees on roof number 20' });
      try { beforeSend(); } catch { /* the store stops the second group */ }
    }
    throw Object.assign(new Error('Batch store failed'), { stored: [], unsure });
  };
  const res = await run(w, write('thirty.json', many.slice(0, 30)));
  assert.equal(res.unconfirmed, 10, `${then}: ${res.message}`);
  assert.equal(new Set(w.stored).size, w.stored.length, `${then}: stored twice`);
  assert.equal(res.complete, false);
  assert.match(res.message, /wait a few minutes/, then);
}

// The vault cannot be read: the words are about the import.
{
  const res = await run(world({ existing: async () => { throw new Error('nothing was exported'); } }), manyFile);
  assert.equal(res.error, 'memories_not_read');
  assert.doesNotMatch(res.message, /export/);
}

// The lock is shared with the chat import.
{
  const m = await import('./import-state-manager.js');
  m.setImportStateDirForTests(path.join(dir, 'imports'));
  const chat = m.claimImport('11111111-1111-4111-8111-111111111111')!;
  assert.equal(m.claimOwnImport(), null);
  assert.equal(m.ownImportRuns(), false);
  chat.release();
  const own = m.claimOwnImport()!;
  assert.equal(m.claimOwnImport(), null);
  assert.equal(m.ownImportRuns(), true);
  // An import of stored facts (no conversations) waits for it too.
  const { configureImportRuntime, handlePluginImportFrom } = await import('./import-runtime.js');
  let storedCalls = 0;
  configureImportRuntime({
    storeExtractedFacts: (async (facts: unknown[]) => { storedCalls++; return facts.length; }) as never,
    getImportPlan: (async () => ({ managed: false, tier: null })) as never,
  });
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  const mem0 = () => handlePluginImportFrom(
    { source: 'mem0', content: JSON.stringify({ memories: [{ id: 'm1', memory: 'User keeps bees' }] }), disclosure_confirmed: true },
    quiet as never,
  ) as Promise<Record<string, unknown>>;
  const blocked = await mem0();
  assert.deepEqual([blocked.reason, storedCalls], ['already_running', 0], JSON.stringify(blocked));
  own.release();
}

fs.rmSync(dir, { recursive: true, force: true });
console.log('ALL TESTS PASSED');
