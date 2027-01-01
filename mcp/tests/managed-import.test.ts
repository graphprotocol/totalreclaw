/**
 * `totalreclaw_import` of a TotalReclaw export file on the managed service:
 * the preview, the plan limit, reruns, forgotten and sensitive memories.
 * The real core reads the file and holds the plan rule.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ForgottenList } from '../src/forget/guard';
import { decrypt } from '../src/subgraph/crypto';
import { clearImportTokens, importOwnExport, type ImportDeps, type Plan } from '../src/subgraph/import-own';
import { importProgress } from '../src/subgraph/import-run';
import { RelayBusyError } from '../src/subgraph/relay-busy';
import type { FactPayload } from '../src/subgraph/protobuf';
import { keyAuth } from './helpers/key-auth';
import { indexHandlers } from './helpers/index-handlers';
import { ClientTooOld, WriteRejected } from '../src/subgraph/refused';
import { SignInFailed } from '../src/relay-login';

const KEY = Buffer.alloc(32, 7);
const OWNER = '0xabc0000000000000000000000000000000000001';
const core = require('@totalreclaw/core');

let vault: string[];
let sent: FactPayload[];
let logs: string[];
let plan: Plan | null;
let forgotten: ForgottenList;
let clock: number;
let sendFails: ((call: number) => Error | null) | null;
let sends: number;
let dir: string;
let listUnreadable: boolean;
let unconfirmed: string[];
let waits: number[];
let closed: boolean;
/** When set, a call answers at once while the import goes on. */
let answerAtOnce: boolean;
let hold: Promise<void> | null;
let embeds: number;
/** The model loads for this many calls, then fails. */
let modelFailsAfter: number;
let tagged: string[][];

const blobOf = (p: FactPayload) => JSON.parse(decrypt(Buffer.from(p.encryptedBlob, 'hex').toString('base64'), KEY));

const deps = (): ImportDeps => ({
  core,
  guard: core,
  owner: OWNER,
  eoa: OWNER,
  plan: async () => plan,
  existing: async () => ({ texts: [...vault], pending: [...unconfirmed], unreadable: 0 }),
  // "attic" memories get a vector at a right angle to every other text's.
  embed: async (text) => {
    embeds++;
    if (embeds > modelFailsAfter) throw new Error('model download failed');
    if (text.includes('attic')) return Array.from({ length: 640 }, (_v, i) => (i % 2 ? -0.1 : 0.1));
    return Array(640).fill(0.1);
  },
  forgottenCannotRead: () => listUnreadable,
  forgotten,
  isBlocked: () => false,
  tagger: {
    factTags: (_t, _e, names) => {
      tagged.push(names ?? []);
      return ['ab'.repeat(32)];
    },
    contentFp: (t) => `fp:${t}`,
  },
  encryptionKey: KEY,
  encryptEmbedding: () => 'emb',
  sleep: async (ms) => void waits.push(ms),
  closed: () => closed,
  answerAfter: () => (answerAtOnce ? Promise.resolve() : new Promise<void>(() => {})),
  send: async (records) => {
    await hold;
    sends++;
    const failure = sendFails?.(sends);
    if (failure) throw failure;
    sent.push(...records);
    vault.push(...records.map((r) => blobOf(r).text));
    return { success: true, txHash: '0x1' };
  },
  log: (line) => logs.push(line),
  now: () => clock,
  stateDir: path.join(dir, 'state'),
});

const fact = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  text: `User keeps box number ${n} in the attic`,
  type: 'claim',
  importance: 6,
  created_at: '2025-03-01T10:00:00.000Z',
  source: 'user',
  ...extra,
});

function file(facts: unknown[], extra: Record<string, unknown> = {}): string {
  const at = path.join(dir, 'export.json');
  fs.writeFileSync(at, JSON.stringify({ format: 'totalreclaw-export', version: 1, facts, ...extra }));
  return at;
}

async function run(args: Record<string, unknown>) {
  // A new preview comes later than the wait after an earlier send.
  if (!args.confirm_token) clock += 61_000;
  const result = await importOwnExport(deps(), args);
  return { ...JSON.parse(result.content[0].text), isError: result.isError === true };
}

/** A run of its own, over a file that holds `content`. */
function runContent(content: unknown) {
  const at = path.join(dir, 'given.json');
  fs.writeFileSync(at, content as string);
  return run({ path: at });
}

/** Preview, then the call with its token. */
async function both(at: string, extra: Record<string, unknown> = {}) {
  const first = await run({ path: at });
  clock += 6000;
  return run({ path: at, confirm_token: first.confirm_token, ...extra });
}

beforeEach(() => {
  vault = [];
  sent = [];
  logs = [];
  plan = { tier: 'free', limit: 250, used: 0 };
  forgotten = new ForgottenList();
  clock = Date.parse('2027-01-01T00:00:00Z');
  sendFails = null;
  sends = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-import-'));
  clearImportTokens();
  listUnreadable = false;
  unconfirmed = [];
  waits = [];
  closed = false;
  answerAtOnce = false;
  hold = null;
  embeds = 0;
  modelFailsAfter = Infinity;
  tagged = [];
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('the first call writes nothing and says what the file holds', async () => {
  vault = [fact(1).text];
  const answer = await run({ path: file([fact(1), fact(2), fact(2), fact(3, { type: 'preference' })]) });
  expect(sent).toEqual([]);
  expect(answer).toMatchObject({
    preview: true,
    imported: 0,
    in_file: 4,
    already_in_your_account: 1,
    repeated_in_file: 1,
    to_import: 2,
    monthly: { limit: 250, used: 0, this_import_uses: 2, do_not_fit: 0 },
  });
  expect(answer.confirm_token).toEqual(expect.any(String));
});

test('keeps what a memory is: type, dates, scope, pin, reason, entities, metadata, agent', async () => {
  const full = fact(1, {
    type: 'preference',
    scope: 'work',
    volatility: 'stable',
    pinned: true,
    reasoning: 'because it is dry',
    entities: [{ name: 'attic', type: 'place' }],
    session_id: 's-1',
    agent_name: 'John',
    replaces: 'an-id-of-the-old-account',
    metadata: { subtype: 'session_crystal', key_outcomes: ['boxes moved'] },
  });
  const answer = await both(file([full]));
  expect(answer).toMatchObject({ success: true, complete: true, imported: 1 });
  const blob = blobOf(sent[0]);
  expect(blob).toMatchObject({
    text: full.text,
    type: 'preference',
    source: 'user',
    scope: 'work',
    volatility: 'stable',
    importance: 6,
    pin_status: 'pinned',
    reasoning: 'because it is dry',
    entities: [{ name: 'attic', type: 'place' }],
    agent_name: 'John',
    created_at: '2025-03-01T10:00:00.000Z',
    metadata: { subtype: 'session_crystal', key_outcomes: ['boxes moved'], session_id: 's-1' },
  });
  expect(blob.superseded_by).toBeUndefined();
  expect(JSON.stringify(blob)).not.toContain('an-id-of-the-old-account');
  expect(blob.id).not.toBe(full.id);
});

test('the same file again imports nothing', async () => {
  const at = file([fact(1), fact(2)]);
  await both(at);
  const again = await run({ path: at });
  expect(again).toMatchObject({ success: true, complete: true, imported: 0, already_in_your_account: 2 });
  expect(sent).toHaveLength(2);
});

test('a token of another file, or none, writes nothing', async () => {
  const first = await run({ path: file([fact(1)]) });
  const other = await run({ path: file([fact(2)]), confirm_token: first.confirm_token });
  expect(other.preview).toBe(true);
  expect(sent).toEqual([]);
});

test('stops at the monthly limit and goes on after it resets', async () => {
  plan = { tier: 'free', limit: 250, used: 248 };
  const at = file([fact(1), fact(2), fact(3)]);
  const answer = await both(at);
  expect(answer).toMatchObject({ complete: false, imported: 2, not_yet_imported: 1 });
  expect(answer.message).toContain('do not fit');
  plan = { tier: 'free', limit: 250, used: 0 };
  const later = await both(at);
  expect(later).toMatchObject({ complete: true, imported: 1, already_in_your_account: 2 });
});

test.each([
  [null, 'tier_unknown'],
  [{ tier: 'free' }, 'limit_unknown'],
  [{ tier: 'free', limit: 250, used: 250 }, 'limit_reached'],
])('plan %j: stops with %s and writes nothing', async (value, reason) => {
  plan = value;
  const answer = await run({ path: file([fact(1)]) });
  expect(answer).toMatchObject({ success: false, error: reason, imported: 0, isError: true });
  expect(answer.confirm_token).toBeUndefined();
  expect(sent).toEqual([]);
});

test('a forgotten memory is never imported, whatever is passed', async () => {
  forgotten.add({ id: fact(1).id, text: fact(1).text });
  const at = file([fact(1), fact(2)]);
  const preview = await run({ path: at });
  expect(preview).toMatchObject({ forgotten_left_out: 1 });
  expect(preview.forgotten).toBeUndefined();
  expect(await both(at, { include_forgotten: [1] })).toMatchObject({ imported: 1, forgotten_left_out: 1 });
  expect(sent.map((p) => blobOf(p).text)).toEqual([fact(2).text]);
  expect(forgotten.entries()).toHaveLength(1);
});

test('a sensitive memory is left out, never quoted, and stored only when named', async () => {
  const card = fact(1, { text: 'My card number is 4111 1111 1111 1111' });
  const at = file([card]);
  const preview = await run({ path: at });
  expect(preview).toMatchObject({ imported: 0, sensitive_left_out: 1 });
  expect(JSON.stringify(preview)).not.toContain('4111');
  const soon = await run({ path: at, confirm_token: preview.confirm_token, include_sensitive: [1] });
  expect(soon.error).toBe('confirmation_too_soon');
  clock += 6000;
  const yes = await run({ path: at, confirm_token: preview.confirm_token, include_sensitive: [1] });
  expect(yes).toMatchObject({ imported: 1 });
});

test('a failed send is not called done, and the next run goes on', async () => {
  const facts = Array.from({ length: 40 }, (_v, i) => fact(i + 1));
  const at = file(facts);
  sendFails = (call) => (call === 2 ? new Error('quota_exceeded') : null);
  const answer = await both(at);
  expect(answer.complete).toBe(false);
  expect(answer.imported + answer.not_stored + answer.unconfirmed + answer.not_yet_imported).toBe(40);
  sendFails = null;
  const again = await both(at);
  expect(again).toMatchObject({ complete: true, imported: 40 - answer.imported });
});

describe('a long import goes on in the background', () => {
  const many = (n: number) => file(Array.from({ length: n }, (_v, i) => fact(i + 1)));
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  const release = () => {
    let go!: () => void;
    hold = new Promise<void>((resolve) => { go = resolve; });
    return async () => { go(); hold = null; await settle(); };
  };

  /** A started import that is still sending. */
  async function started(at: string) {
    const preview = await run({ path: at });
    const finish = release();
    answerAtOnce = true;
    const first = await run({ path: at, confirm_token: preview.confirm_token });
    return { first, finish, token: preview.confirm_token };
  }

  test('says first that it is not finished, gives progress, then the end', async () => {
    const { first, finish } = await started(many(70));
    expect(first).toMatchObject({ running: true, complete: false, imported: 0, total: 70, left: 70 });
    expect(first.message).toMatch(/^NOT finished: 70 of 70 memories are still to be imported/);
    expect(first.message).toContain('Keep the app open');
    expect(first.message).toContain('import the same file again: what is already there is not stored again');
    expect(importProgress()).toEqual({ imported: 0, total: 70 });
    expect(await run({})).toMatchObject({ running: true, left: 70 });
    await finish();
    const end = await run({});
    expect(end).toMatchObject({ complete: true, imported: 70 });
    expect(end.running).toBeUndefined();
    expect(importProgress()).toBeNull();
    expect(sends).toBe(3);
  });

  test('one import at a time', async () => {
    const at = many(3);
    const { finish } = await started(at);
    expect(await run({ path: at })).toMatchObject({ running: true });
    const other = path.join(dir, 'other.json');
    fs.writeFileSync(other, JSON.stringify({ format: 'totalreclaw-export', version: 1, facts: [fact(9)] }));
    expect(await run({ path: other })).toMatchObject({ error: 'import_running', imported: 0, isError: true });
    await finish();
    expect(sends).toBe(1);
  });

  test('the token starts one import only', async () => {
    const at = many(3);
    const { finish, token } = await started(at);
    await finish();
    expect(await run({ path: at, confirm_token: token })).toMatchObject({ imported: 3, complete: true });
    expect(sends).toBe(1);
  });

  test('tries a failed batch again, with a wait', async () => {
    sendFails = (call) => (call === 1 ? Object.assign(new Error('refused'), { userOpNotSent: true }) : null);
    expect(await both(many(3))).toMatchObject({ complete: true, imported: 3 });
    expect(waits).toEqual([10_000]);
  });

  test('stops after three failed batches in a row', async () => {
    sendFails = () => Object.assign(new Error('the service is down'), { userOpNotSent: true });
    const out = await both(many(40));
    expect(sends).toBe(3);
    expect(out).toMatchObject({ complete: false, imported: 0, stopped: 'failed', not_yet_imported: 40 });
    expect(out.message).toContain('Keep the file and import it again');
  });

  test('a refused sign-in says why the run stopped', async () => {
    sendFails = () => new SignInFailed('TotalReclaw sign-in was refused (test).');
    const at = file(Array.from({ length: 40 }, (_v, i) => fact(i)));
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const out = await both(at);
    expect(out).toMatchObject({ complete: false, imported: 0, stopped: 'failed' });
    expect(out.message).toContain('TotalReclaw sign-in was refused (test). 0 are imported');
    expect(out.message).not.toContain('3 failed tries');
  });

  test('a busy service only makes it wait', async () => {
    sendFails = (call) => (call <= 5 ? new RelayBusyError(30, 'https://relay.invalid') : null);
    expect(await both(many(3))).toMatchObject({ complete: true, imported: 3 });
    expect(waits).toEqual(Array(5 * 12).fill(5_000)); // a minute each time, in steps
  });

  /** A wait passes the time it asks for. */
  const timed = (): ImportDeps => ({ ...deps(), sleep: async (ms) => void (waits.push(ms), (clock += ms)) });
  const waited = () => waits.reduce((a, b) => a + b, 0);
  const asks = (seconds: number) => new RelayBusyError(seconds, 'https://relay.invalid');
  const yes = async (given: ImportDeps, at: string) => {
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return { token: preview.confirm_token, out: JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text) };
  };

  test.each([
    ['as long as it asks', 1_800, 1_800_000],
    ['65 minutes at most at a time', 7_200, 3_900_000],
  ])('it waits %s', async (_what, asked, ms) => {
    sendFails = (call) => (call === 1 ? asks(asked) : null);
    expect((await yes(timed(), many(3))).out).toMatchObject({ complete: true, imported: 3 });
    expect(waited()).toBe(ms);
    expect(new Set(sent.map((p) => p.id)).size).toBe(3);
  });

  test('it goes on however often it is asked to wait', async () => {
    sendFails = (call) => (call <= 40 ? asks(1_800) : null);
    expect((await yes(timed(), many(3))).out).toMatchObject({ complete: true, imported: 3 });
  });

  test('during a long wait: the status says how many are in and when, and a second yes starts nothing', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    sendFails = (call) => (call === 2 ? asks(1_800) : null);
    let wake = (): void => {};
    const given: ImportDeps = {
      ...deps(),
      answerAfter: () => new Promise<void>((r) => setTimeout(r, 30)),
      sleep: () => new Promise<void>((r) => { wake = r; }),
    };
    const at = file(Array.from({ length: 30 }, (_v, i) => fact(i, { text: `Fact number ${i}. ${'zzz '.repeat(400)}` })));
    const { token, out } = await yes(given, at);
    expect(out).toMatchObject({ running: true, total: 30 });
    expect(out.imported).toBeGreaterThan(0);
    expect(out.message).toContain(`(${out.imported} imported so far)`);
    expect(out.message).toContain('the import goes on by itself in about 30 minutes');
    for (const args of [{}, { path: at, confirm_token: token }, { path: at }]) {
      const again = JSON.parse((await importOwnExport(given, args)).content[0].text);
      expect(again).toMatchObject({ running: true, imported: out.imported });
    }
    expect(sends).toBe(2);
    const stopped = JSON.parse((await importOwnExport(given, { stop: true })).content[0].text);
    expect(stopped).toMatchObject({ stopped: 'user', imported: out.imported });
    wake();
  });

  test('an app closed during a long wait ends it within a step, and the file goes on later', async () => {
    sendFails = (call) => (call === 1 ? asks(1_800) : null);
    const given: ImportDeps = { ...timed(), sleep: async (ms) => void (waits.push(ms), (closed = true)) };
    const at = many(3);
    expect((await yes(given, at)).out).toMatchObject({ stopped: 'closed', imported: 0, finished: false });
    expect(waits).toEqual([5_000]);
    closed = false;
    clearImportTokens();
    clock += 61_000;
    expect((await yes(timed(), at)).out).toMatchObject({ complete: true, imported: 3 });
  });

  test('what was saved during a long wait is not stored again', async () => {
    sendFails = (call) => (call === 1 ? asks(1_800) : null);
    const given: ImportDeps = {
      ...deps(),
      sleep: async (ms) => {
        if (waits.push(ms) === 1) vault.push(fact(2).text);
        clock += ms;
      },
    };
    expect((await yes(given, many(3))).out).toMatchObject({ complete: true, imported: 2, already_in_your_account: 1 });
    expect(sent.map((p) => blobOf(p).text)).not.toContain(fact(2).text);
  });

  test('two sends in a row with no confirmation from a busy service end the run', async () => {
    sendFails = () => Object.assign(asks(1_800), { userOpSent: true });
    const out = (await yes(timed(), file(Array.from({ length: 200 }, (_v, i) => fact(i + 1))))).out;
    expect(out).toMatchObject({ stopped: 'unconfirmed', imported: 0, finished: false });
    expect(sends).toBe(2);
    expect(waited()).toBe(1_800_000);
  });

  test('a service that stays down before every send ends the run, and the file goes on later', async () => {
    const down = () => new RelayBusyError(60, 'https://relay.invalid', 503);
    sendFails = () => Object.assign(down(), { userOpNotSent: true });
    const at = many(3);
    expect((await yes(timed(), at)).out).toMatchObject({ stopped: 'unavailable', imported: 0, finished: false });
    expect(sends).toBe(5);
    sendFails = null;
    clearImportTokens();
    clock += 61_000;
    expect((await yes(timed(), at)).out).toMatchObject({ complete: true, imported: 3 });
  });

  test.each([
    ['the allowance is used up', () => new Error('quota_exceeded'), 'quota_exceeded'],
    ['this version is too old', () => new ClientTooOld(), 'client_unsupported'],
  ])('stops at once when %s', async (_what, failure, stopped) => {
    sendFails = failure;
    expect(await both(many(40))).toMatchObject({ complete: false, stopped });
    expect(sends).toBe(1);
  });

  test.each([
    ['the account changes', () => clearImportTokens()],
    ['the app is closed', () => { closed = true; }],
  ])('sends nothing more when %s', async (_what, happen) => {
    const { finish } = await started(many(70));
    await settle(); // the first operation is being sent
    happen();
    await finish();
    expect(sends).toBe(1);
    expect(importProgress()).toBeNull();
  });
});

test('an old plugin file says what it cannot tell, and its memories become claims', async () => {
  const at = path.join(dir, 'old.json');
  fs.writeFileSync(at, JSON.stringify([{ id: 'a', text: 'User sails on Sundays', metadata: {}, created_at: '2025-01-01T00:00:00Z' }]));
  const answer = await run({ path: at });
  expect(answer.by_type).toEqual({ not_said: 1 });
  expect(answer.notes.join(' ')).toContain('may not hold every memory, and it has no types or pins');
  await both(at);
  expect(blobOf(sent[0])).toMatchObject({ type: 'claim', source: 'external' });
});

test('says what the file claims before the yes, and takes no date in the future', async () => {
  const at = file([fact(1, { pinned: true, type: 'directive', created_at: '2099-01-01T00:00:00Z' })]);
  const answer = await run({ path: at });
  expect(answer.marked_as).toEqual({ pinned: 1, directives: 1, said_by_you: 1 });
  await both(at);
  expect(blobOf(sent[0]).created_at.startsWith('2099')).toBe(false);
});

test('an id on the forgotten list leaves a memory out, also with another text', async () => {
  forgotten.add({ id: fact(1).id, text: 'something else entirely about gardening' });
  expect((await run({ path: file([fact(1)]) })).forgotten_left_out).toBe(1);
});

test('superseded_by does not make a memory obsolete', async () => {
  const answer = await both(file([fact(1, { pinned: true, superseded_by: fact(2).id }), fact(2)]));
  expect(answer.imported).toBe(2);
});

test.each([
  ['# Memories', 'not_json'],
  ['{"facts":[{"text":"x"}]}', 'not_a_totalreclaw_export'],
])('refuses %j with %s', async (content, error) => {
  expect(await runContent(content)).toMatchObject({ error, imported: 0, isError: true });
});

test('a file with more entries than core reads gets its own sentence', async () => {
  const content = `{"format":"totalreclaw-export","version":1,"facts":[${'0,'.repeat(200_000)}0]}`;
  const out = await runContent(content);
  expect(out).toMatchObject({ error: 'too_many_entries', imported: 0, isError: true });
  expect(JSON.stringify(out)).toContain('200,000 entries');
});

describe('preview, checks and answers', () => {
  const card = '4111 1111 1111 1111';

  test('forgotten memories are only counted', async () => {
    const plain = fact(1);
    const private_ = fact(2, { text: `My card number is ${card}` });
    forgotten.add({ id: plain.id, text: plain.text });
    forgotten.add({ id: private_.id, text: private_.text });
    const out = await run({ path: file([plain, private_]) });
    expect(out.forgotten_left_out).toBe(2);
    expect(out.forgotten).toBeUndefined();
    expect(JSON.stringify(out)).not.toMatch(/4111|attic/);
  });

  test('the import needs a readable list of forgotten memories', async () => {
    listUnreadable = true;
    const out = await run({ path: file([fact(1)]) });
    expect(out).toMatchObject({ error: 'forgotten_list_unreadable', imported: 0, isError: true });
    expect(out.message).toContain('forget-ledger');
    expect(out.confirm_token).toBeUndefined();
  });

  test('the word check gets the forgotten list without its vectors', async () => {
    forgotten.add({ id: fact(9).id, text: 'something else entirely about gardening', embedding: Array(640).fill(0.1) });
    const given: string[] = [];
    const guard = {
      ...core,
      checkForgottenWrite: (t: string, e: string, entries: string) => {
        given.push(entries);
        return core.checkForgottenWrite(t, e, entries);
      },
    };
    await importOwnExport({ ...deps(), guard }, { path: file([fact(1)]) });
    expect(given.length).toBeGreaterThan(0);
    expect(given.join('')).not.toContain('embedding');
  });

  test('the preview does not ask the model, and says what is checked later', async () => {
    forgotten.add({ id: fact(9).id, text: 'something else entirely about gardening' });
    const out = await run({ path: file([fact(1), fact(2)]) });
    expect(embeds).toBe(0);
    expect(out.notes.join(' ')).toContain('during the import');
  });

  test('the import checks by meaning', async () => {
    // The pair of the shared guard cases: only the vectors tie the two together.
    forgotten.add({ id: fact(9).id, text: 'User is vegetarian', embedding: Array(640).fill(0.1) });
    const at = file([fact(1, { text: 'User does not eat meat' }), fact(2)]);
    const preview = await run({ path: at });
    expect(preview).toMatchObject({ to_import: 2, forgotten_left_out: 0 });
    const done = await run({ path: at, confirm_token: preview.confirm_token });
    expect(done).toMatchObject({ imported: 1, forgotten_left_out: 1, finished: true, complete: false });
    expect(sent.map((p) => blobOf(p).text)).toEqual([fact(2).text]);
  });

  test('a preview that takes too long says so', async () => {
    const slow = { ...core, normalizeText: (t: string) => { clock += 20_000; return core.normalizeText(t); } };
    const result = await importOwnExport({ ...deps(), core: slow }, { path: file([1, 2, 3, 4].map((n) => fact(n))) });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'check_took_too_long', imported: 0 });
  });

  test.each([
    ['a number', { note: 4111111111111111 }],
    ['a key', { [card]: 'x' }],
    ['one of two values with the same joined name', { a: { b: card }, 'a.b': 'x' }],
  ])('every part of metadata is checked (%s)', async (_what, metadata) => {
    const out = await run({ path: file([fact(1, { metadata })]) });
    expect(out).toMatchObject({ sensitive_left_out: 1 });
  });

  test('a bad entity is left out and counted, the memory is stored', async () => {
    const out = await both(file([fact(1, { entities: [{ name: 'attic', type: 'place' }, { name: 'x', type: 'room' }, { name: 'y', type: 'tool', role: null }] })]));
    expect(out.imported).toBe(1);
    expect(blobOf(sent[0]).entities).toEqual([{ name: 'attic', type: 'place' }, { name: 'y', type: 'tool' }]);
    expect(out.notes.join(' ')).toContain('1 names of people, places or things');
  });

  test('entity names get search tags', async () => {
    await both(file([fact(1, { entities: [{ name: 'attic', type: 'place' }] })]));
    expect(tagged.at(-1)).toEqual(['attic']);
  });

  test('a memory that cannot be stored is not answered with "run it again"', async () => {
    const out = await both(file([fact(1, { text: 'a '.repeat(30_000) })]));
    expect(out).toMatchObject({ imported: 0, cannot_be_stored: 1 });
    expect(out.message).toContain('Finished. 1 was left out: 1 too long or not a valid memory');
  });

  test('a version that is too old gets that answer', async () => {
    sendFails = () => new ClientTooOld();
    const out = await both(file([fact(1)]));
    expect(out.error).toBe('client_unsupported');
    expect(out.message).not.toContain('again later');
  });

  test('rows of an old format are named as such', async () => {
    const out = await run({ path: file([fact(1, { stored: { t: 'x', c: 'fact' } })]) });
    expect(out.notes.join(' ')).toContain('1 memories are from an old format');
  });
});

describe('"complete" means every memory of the file is in the account', () => {
  test('a write with no answer is not complete, and neither is the next run', async () => {
    sendFails = () => new Error('timed out waiting for the receipt');
    const at = file([fact(1)]);
    expect(await both(at)).toMatchObject({ complete: false, unconfirmed: 1, imported: 0 });
    unconfirmed = [fact(1).text];
    sendFails = null;
    const later = await run({ path: at });
    expect(later).toMatchObject({ complete: false, not_confirmed: 1, already_in_your_account: 0, imported: 0 });
    expect(later.message).toContain('Keep the file');
    expect(sent).toEqual([]);
  });

  test('an entity with an empty name does not cost the memory', async () => {
    const out = await both(file([fact(1, { entities: [{ name: ' ', type: 'place' }] })]));
    expect(out).toMatchObject({ complete: true, imported: 1 });
  });

  test('a memory that cannot be stored keeps every run incomplete', async () => {
    const at = file([fact(1, { text: 'a '.repeat(30_000) }), fact(2)]);
    expect(await both(at)).toMatchObject({ complete: false, imported: 1 });
    expect(await both(at)).toMatchObject({ complete: false, imported: 0 });
  });

  test.each([
    ['a forgotten memory', () => forgotten.add({ id: fact(1).id, text: fact(1).text }), fact(1)],
    ['a sensitive memory', () => undefined, fact(1, { text: 'My card number is 4111 1111 1111 1111' })],
    ['an entry with no text', () => undefined, { id: 'x' }],
  ])('%s left out is not complete', async (_what, arrange, entry) => {
    arrange();
    const at = file([entry, fact(2)]);
    expect(await both(at)).toMatchObject({ complete: false, imported: 1 });
    const again = await run({ path: at });
    expect(again).toMatchObject({ complete: false, imported: 0 });
    expect(again.message).toContain('Finished. 1 was left out');
  });
});

describe("the server's own folder", () => {
  const body = () => fs.readFileSync(file([fact(1)]), 'utf8');
  const put = (...parts: string[]) => {
    const at = path.join(dir, 'state', ...parts);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, body());
    return at;
  };

  test('reads an export from its exports folder', async () => {
    expect((await run({ path: put('exports', 'totalreclaw-memories-1.json') })).preview).toBe(true);
  });

  test.each([
    [['credentials.json']],
    [['totalreclaw-memories-1.json']],
    [['exports', 'notes.json']],
    [['exports', 'old', 'totalreclaw-memories-1.json']],
  ])('refuses %j', async (parts) => {
    expect(await run({ path: put(...parts) })).toMatchObject({ error: 'file_not_allowed', isError: true });
  });

  test('a link does not get around it, from outside or from the exports folder', async () => {
    const secret = put('credentials.json');
    const outside = path.join(dir, 'totalreclaw-a.json');
    fs.symlinkSync(secret, outside);
    fs.mkdirSync(path.join(dir, 'state', 'exports'), { recursive: true });
    const inside = path.join(dir, 'state', 'exports', 'totalreclaw-b.json');
    fs.symlinkSync(secret, inside);
    fs.symlinkSync(path.join(dir, 'state'), path.join(dir, 'door'));
    for (const at of [outside, inside, path.join(dir, 'door', 'credentials.json')]) {
      expect((await run({ path: at })).error).toBe('file_not_allowed');
    }
  });
});

test('no memory text or path in the log', async () => {
  await both(file([fact(1)]));
  expect(logs.join(' ')).not.toContain('attic');
});

describe('the tool of index.ts', () => {
  const { handleImportSubgraph } = indexHandlers('handleImportSubgraph');
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.TOTALRECLAW_STATE_DIR;
  });

  test.each([
    [200, { tier: 'free', free_writes_limit: 250, free_writes_used: 7 }, undefined],
    [500, {}, 'tier_unknown'],
  ])('reads the plan now (HTTP %i) and the vault, and writes nothing', async (status, billing, error) => {
    process.env.TOTALRECLAW_STATE_DIR = path.join(dir, 'state');
    const asked: string[] = [];
    globalThis.fetch = (async (url: unknown) => {
      if (String(url).includes('/v1/auth/')) return new Response('', { status: 404 }); // These mocks are a relay without the login routes.
      asked.push(String(url));
      return String(url).includes('/v1/billing/status')
        ? new Response(JSON.stringify(billing), { status })
        : new Response(JSON.stringify({ data: { facts: [] } }), { status: 200 });
    }) as typeof fetch;
    const state = {
      smartAccountAddress: OWNER,
      ownerAddress: OWNER,
      authKey: Buffer.alloc(32, 1),
      login: keyAuth('01'.repeat(32)),
      encryptionKey: KEY,
      serverUrl: 'http://127.0.0.1:9',
    };
    const result = (await handleImportSubgraph(state as never, { path: file([fact(1)]) })) as {
      content: Array<{ text: string }>;
    };
    const answer = JSON.parse(result.content[0].text);
    expect(answer.error).toBe(error);
    if (!error) expect(answer.monthly).toEqual({ limit: 250, used: 7, this_import_uses: 1, do_not_fit: 0 });
    expect(asked.some((u) => u.includes('bundler'))).toBe(false);
  });
});

describe('the answer says whether there is more to do', () => {
  test('left out on purpose: finished, not complete, with reasons', async () => {
    forgotten.add({ id: fact(2).id, text: fact(2).text });
    forgotten.add({ id: fact(4).id, text: fact(4).text });
    const at = file([fact(1), fact(2), fact(3, { expires_at: '2020-01-01T00:00:00Z' }), fact(4)]);
    const done = await both(at);
    expect(done).toMatchObject({ complete: false, finished: true, imported: 1 });
    expect(done.message).toContain('Finished. 3 were left out: 2 you had forgotten, 1 expired. Importing again does not change this.');
    expect(done.message).toContain('To store a forgotten one anyway, the user can tell you to remember it.');
    expect(done.message).not.toContain('attic');
    const again = await both(at);
    expect(again).toMatchObject({ complete: false, finished: true, imported: 0 });
    expect(again.message).toContain('Finished. 3 were left out');
  });

  test('the numbers of sensitive memories count the readable ones, and the answer says so', async () => {
    const card_ = fact(2, { text: 'My card number is 4111 1111 1111 1111' });
    const out = await run({ path: file([{ id: 'x', created_at: '2025-01-01T00:00:00Z' }, fact(1), card_]) });
    expect(out.sensitive).toEqual([{ n: 2, category: expect.any(String) }]);
    expect(out.notes).toContain('The numbers n count the readable memories.');
  });

  test('everything stored is complete and finished', async () => {
    expect(await both(file([fact(1)]))).toMatchObject({ complete: true, finished: true });
  });

  test('a write with no answer is not finished', async () => {
    sendFails = () => new Error('socket hang up');
    const out = await both(file([fact(1)]));
    expect(out).toMatchObject({ complete: false, finished: false });
    expect(out.message).toContain('Keep the file and import it again');
    expect(out.message).not.toContain('Importing again does not change this');
  });

  test('a model that does not load is temporary: it is tried once and nothing is lost', async () => {
    modelFailsAfter = 0;
    const at = file(Array.from({ length: 30 }, (_v, i) => fact(i + 1)));
    const out = await both(at);
    expect(embeds).toBe(2);
    expect(out).toMatchObject({ complete: false, finished: false, imported: 0, not_stored: 30, cannot_be_stored: 0 });
    expect(out.error).toBe('model_not_loaded');
    expect(out.message).toContain('nothing was imported. This is temporary: nothing is lost, keep the file');
    // No yes is left: the next run shows the preview again.
    expect(out.confirm_token).toBeUndefined();
    modelFailsAfter = Infinity;
    expect(await both(at)).toMatchObject({ complete: true, imported: 30 });
  });

  test('what was prepared before the model failed is still stored', async () => {
    modelFailsAfter = 3;
    const out = await both(file(Array.from({ length: 10 }, (_v, i) => fact(i + 1))));
    expect(out).toMatchObject({ imported: 3, not_stored: 7, finished: false });
  });

  test('only a version refusal is called client_unsupported', async () => {
    sendFails = () => new WriteRejected('payload_undecodable');
    expect((await both(file([fact(1)]))).error).toBe('payload_undecodable');
  });
});

test('a model that fails in a later chunk stores what was ready and stops', async () => {
  modelFailsAfter = 40;
  const out = await both(file(Array.from({ length: 70 }, (_v, i) => fact(i + 1))));
  expect(out).toMatchObject({ imported: 40, not_stored: 30, finished: false, error: 'model_not_loaded' });
  expect(out.message).toContain('nothing is lost, keep the file');
});

describe('what may start and go on', () => {
  const many = (n: number) => file(Array.from({ length: n }, (_v, i) => fact(i + 1)));

  test('one text that the model refuses is counted and the rest goes on', async () => {
    const at = file([fact(1), fact(2, { text: 'refused text in the attic' }), fact(3)]);
    const bad = { ...deps(), embed: async (text: string) => {
      if (text.startsWith('refused')) throw new Error('too long for the model');
      return deps().embed(text);
    } };
    const preview = JSON.parse((await importOwnExport(bad, { path: at })).content[0].text);
    const out = JSON.parse((await importOwnExport(bad, { path: at, confirm_token: preview.confirm_token })).content[0].text);
    expect(out).toMatchObject({ imported: 2, cannot_be_stored: 1, finished: true, complete: false });
  });

  test('two calls with one yes start one import', async () => {
    const at = many(3);
    const preview = await run({ path: at });
    const args = { path: at, confirm_token: preview.confirm_token };
    await Promise.all([run(args), run(args)]);
    expect(sent).toHaveLength(3);
  });

  test('another program that is importing holds it off', async () => {
    const at = many(3);
    const preview = await run({ path: at });
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'import.lock'), JSON.stringify({ pid: process.ppid, token: 'x' }));
    const out = await run({ path: at, confirm_token: preview.confirm_token });
    expect(out).toMatchObject({ error: 'import_running', imported: 0 });
    expect(sent).toEqual([]);
  });

  test('a stopped import leaves no yes behind', async () => {
    const at = many(3);
    const first = await run({ path: at });
    const second = await run({ path: at });
    sendFails = () => new Error('quota_exceeded');
    const out = await run({ path: at, confirm_token: first.confirm_token });
    expect(out.confirm_token).toBeUndefined();
    sendFails = null;
    // The token that started it gives the same last answer and starts nothing.
    expect(await run({ path: at, confirm_token: first.confirm_token })).toEqual(out);
    clock += 61_000;
    expect(await run({ path: at, confirm_token: second.confirm_token })).toMatchObject({ preview: true, imported: 0 });
    expect(sent).toEqual([]);
  });

  test('a memory forgotten while the service was busy is not written', async () => {
    const busy = Object.assign(new Error('busy'), { name: 'RelayBusyError', retryAfterS: 60 });
    sendFails = (call) => (call === 1 ? busy : null);
    const at = many(2);
    const sleeping = { ...deps(), sleep: async () => void forgotten.add({ id: fact(2).id, text: fact(2).text }) };
    const preview = JSON.parse((await importOwnExport(sleeping, { path: at })).content[0].text);
    const out = JSON.parse((await importOwnExport(sleeping, { path: at, confirm_token: preview.confirm_token })).content[0].text);
    expect(sent.map((p) => blobOf(p).text)).toEqual([fact(1).text]);
    expect(out).toMatchObject({ imported: 1, finished: true });
  });
});

describe('a run makes the checks of its start again before every send', () => {
  const many = (n: number) => file(Array.from({ length: n }, (_v, i) => fact(i + 1)));
  const busy = () => Object.assign(new Error('busy'), { name: 'RelayBusyError', retryAfterS: 60 });
  const go = async (given: ImportDeps, at: string) => {
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text);
  };
  const inPause = (what: () => void): ImportDeps => ({ ...deps(), sleep: async () => what() });
  const sentTexts = () => sent.map((p) => blobOf(p).text);

  test('a list that can no longer be read stops it', async () => {
    sendFails = (call) => (call === 1 ? busy() : null);
    const out = await go(inPause(() => { listUnreadable = true; }), many(3));
    expect(sent).toEqual([]);
    expect(out).toMatchObject({ finished: false, error: 'forgotten_list_unreadable', not_yet_imported: 3 });
    expect(out.message).toContain('forget-ledger');
  });

  test('a side text forgotten in a pause leaves the memory out', async () => {
    sendFails = (call) => (call === 1 ? busy() : null);
    const at = file([fact(1, { metadata: { key_outcomes: ['User sold the old piano'] } }), fact(2)]);
    const out = await go(inPause(() => forgotten.add({ id: fact(9).id, text: 'User sold the old piano' })), at);
    expect(sentTexts()).toEqual([fact(2).text]);
    expect(out).toMatchObject({ imported: 1, forgotten_left_out: 1 });
  });

  test('a memory saved in a pause is not stored again', async () => {
    sendFails = (call) => (call === 1 ? busy() : null);
    let saved: string[] = [];
    const given = { ...inPause(() => { saved = [fact(2).text]; }), writtenMeanwhile: () => ({ stored: saved, pending: [] }) };
    const out = await go(given, many(3));
    expect(sentTexts()).toEqual([fact(1).text, fact(3).text]);
    expect(out).toMatchObject({ imported: 2, already_in_your_account: 1, complete: true });
  });

  test('a lock taken over by another program stops it', async () => {
    sendFails = (call) => (call === 1 ? busy() : null);
    const lock = () => fs.writeFileSync(path.join(dir, 'state', 'import.lock'), JSON.stringify({ pid: process.ppid, token: 'x' }));
    const out = await go(inPause(lock), many(3));
    expect(sent).toEqual([]);
    expect(out).toMatchObject({ stopped: 'lock_lost', finished: false });
  });

  test('one memory the service refuses for good does not keep the others out', async () => {
    const bad = fact(2).text;
    const given: ImportDeps = {
      ...deps(),
      send: async (records, payloads, blocked) => {
        if (records.some((r) => blobOf(r).text === bad)) throw new WriteRejected('payload_undecodable');
        return deps().send(records, payloads, blocked);
      },
    };
    const out = await go(given, many(30));
    expect(out).toMatchObject({ imported: 29, not_stored: 1, finished: false });
  });

  test('progress says when it is waiting, and that closing the app stops it', async () => {
    sendFails = (call) => (call === 1 ? busy() : null);
    let wake!: () => void;
    const given: ImportDeps = { ...deps(), answerAfter: () => new Promise<void>((r) => setTimeout(r, 30)),
      sleep: () => new Promise<void>((r) => { wake = r; }) };
    const out = await go(given, many(3));
    expect(out.message).toContain('the import goes on by itself in about a minute');
    expect(out.message).toContain('closing the app stops it');
    wake();
    await new Promise<void>((r) => setTimeout(r, 30));
  });
});

describe('what counts as the same memory, and what is not a forgotten one', () => {
  const summary = (n: number, outcome: string) =>
    fact(n, { type: 'summary', text: 'Trip planning', metadata: { key_outcomes: [outcome] } });

  test('two summaries with one title and different content are both stored, once', async () => {
    let stored: Array<{ text: string; metadata?: Record<string, unknown> }> = [];
    const given: ImportDeps = {
      ...deps(),
      existing: async () => ({ texts: stored, pending: [], unreadable: 0 }),
    };
    const at = file([summary(1, 'Booked the train'), summary(2, 'Chose the hotel')]);
    const go = async () => {
      clock += 61_000;
      const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
      return preview.confirm_token
        ? JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text)
        : preview;
    };
    expect(await go()).toMatchObject({ imported: 2, complete: true, repeated_in_file: 0 });
    stored = sent.map((p) => blobOf(p));
    expect(await go()).toMatchObject({ imported: 0, complete: true, already_in_your_account: 2 });
  });

  test('a text that reads as a request to forget is left out under its own reason', async () => {
    const at = file([fact(1, { text: 'User asked the assistant to forget that Ines proposed PgBouncer' }), fact(2)]);
    const preview = await run({ path: at });
    expect(preview).toMatchObject({ to_import: 1, forgotten_left_out: 0, forget_wish_left_out: 1 });
    const out = await run({ path: at, confirm_token: preview.confirm_token });
    expect(out).toMatchObject({ imported: 1, forgotten_meanwhile: 0, finished: true, complete: false });
    expect(out.message).toContain('1 that read like a wish to forget something');
    expect(out.message).not.toContain('you had forgotten');
  });
});


describe('the shared table of what counts as the same memory', () => {
  const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/own-import-same-v1.json'), 'utf8'));
  const filled = (m: any, i: number) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
    ...m,
    ...(m.metadata?.note === 'LONG' ? { metadata: { note: 'zzz '.repeat(30_000) } } : {}),
    ...(m.reasoning === 'REASON' ? { reasoning: 'because of the sound '.repeat(40) } : {}),
    ...(m.entities === 'TWELVE' ? { entities: Array.from({ length: 12 }, (_v, k) => ({ name: `Name ${k}`, type: 'person' })) } : {}),
  });
  const runs = cases.flatMap((c: any) => [
    [c.name, c, c.entries, c.expect],
    ...(c.entries.length > 1 ? [[`${c.name}, turned round`, c, [...c.entries].reverse(), c.expect_turned]] : []),
  ]);

  test.each(runs)('%s', async (_name: string, c: any, entries: any[], expected: any) => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    for (const text of c.forgotten ?? []) forgotten.add({ id: 'zz', text });
    const account: any[] = (c.account ?? []).map((m: any) => ({ created_at: '2025-03-01T10:00:00Z', type: 'claim', ...m }));
    const given: ImportDeps = {
      ...deps(),
      existing: async () => ({ texts: [...account, ...sent.map((p) => blobOf(p))].map(asExported), pending: [], unreadable: 0 }),
    };
    const at = file(entries.map(filled));
    const go = async () => {
      const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
      if (!preview.preview) return preview;
      return JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text);
    };
    const first = await go();
    const { complete, finished, ...numbers } = expected;
    expect(Object.fromEntries(Object.keys(numbers).map((k) => [k, first[k] ?? 0]))).toEqual(numbers);
    expect([first.complete, first.finished]).toEqual([complete, finished]);
    const stored = sent.length;
    await go();
    expect(sent.length).toBe(stored);
  });
});
/** A stored claim in the names the export gives. */
const asExported = (claim: any) => ({ ...claim, pinned: claim.pinned ?? claim.pin_status === 'pinned' });

describe('the size of one operation', () => {
  const sizes: number[] = [];
  const long = () => file(Array.from({ length: 30 }, (_v, i) => fact(i, { text: `Fact number ${i}. ${'zzz '.repeat(400)}` })));
  const run = async (given: ImportDeps) => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const at = long();
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text);
  };
  const measured = (failFirst?: () => Error): ImportDeps => {
    sizes.length = 0;
    const base = deps();
    return {
      ...base,
      send: async (records, payloads, blocked) => {
        sizes.push(payloads.reduce((n, p) => n + p.length, 0));
        if (failFirst && sizes.length === 1) throw failFirst();
        return base.send(records, payloads, blocked);
      },
    };
  };

  test('an import sends up to 60,000 bytes at once', async () => {
    expect(await run(measured())).toMatchObject({ complete: true, imported: 30 });
    expect(Math.max(...sizes)).toBeGreaterThan(32_000);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(60_000);
  });

  test('after a larger batch reverts on the chain, the rest goes at 32,000', async () => {
    const base = measured();
    const out = await run({
      ...base,
      send: async (records, payloads, blocked) => {
        if (sizes.length > 0) return base.send(records, payloads, blocked);
        sizes.push(payloads.reduce((n, p) => n + p.length, 0));
        return { success: false, txHash: '0x1' };
      },
    });
    expect(out).toMatchObject({ complete: true, imported: 30 });
    expect(sizes[0]).toBeGreaterThan(32_000);
    expect(Math.max(...sizes.slice(1))).toBeLessThanOrEqual(32_000);
  });

  test('after a larger batch is refused unsent, the rest goes at 32,000', async () => {
    const out = await run(measured(() => Object.assign(new Error('refused'), { userOpNotSent: true })));
    expect(out).toMatchObject({ complete: true, imported: 30 });
    expect(Math.max(...sizes.slice(1))).toBeLessThanOrEqual(32_000);
  });
});

describe('stopping a running import', () => {
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  const many = () => file(Array.from({ length: 90 }, (_v, i) => fact(i)));
  const start = async (given: ImportDeps, at: string) => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return { token: preview.confirm_token as string, run: importOwnExport(given, { path: at, confirm_token: preview.confirm_token }) };
  };

  test('the batch being sent finishes, nothing is sent after it, and the yes is over', async () => {
    let release = (): void => {};
    const base = deps();
    const given: ImportDeps = {
      ...base,
      send: async (...args) => {
        await new Promise<void>((resolve) => { release = resolve; });
        return base.send(...args);
      },
    };
    const at = many();
    const { token, run } = await start(given, at);
    await settle();
    const stopping = importOwnExport(given, { stop: true });
    await settle();
    release();
    const out = JSON.parse((await stopping).content[0].text);
    await run;
    expect(sends).toBe(1);
    expect(out).toMatchObject({ complete: false, stopped: 'user', in_file: 90 });
    expect(out.imported).toBeGreaterThan(0);
    expect(out.imported + out.not_yet_imported).toBe(90);
    expect(out.message).toContain('Keep the file and import it again');
    const again = JSON.parse((await importOwnExport(given, { path: at, confirm_token: token })).content[0].text);
    expect(again).toEqual(out);
    clock += 61_000;
    const fresh = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    expect(fresh).toMatchObject({ preview: true, already_in_your_account: out.imported });
    expect(sends).toBe(1);
  });

  test.each([
    ['busy', () => new RelayBusyError(30, 'https://relay.invalid')],
    ['failing', () => Object.assign(new Error('the service is down'), { userOpNotSent: true })],
  ])('a stop during a send that then fails (%s) does not wait', async (_what, failure) => {
    let release = (): void => {};
    const given: ImportDeps = {
      ...deps(),
      sleep: () => new Promise<void>(() => {}),
      send: async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        throw failure();
      },
    };
    const { run } = await start(given, many());
    await settle();
    const stopping = importOwnExport(given, { stop: true });
    await settle();
    release();
    const out = JSON.parse((await stopping).content[0].text);
    await run;
    expect(out).toMatchObject({ stopped: 'user', imported: 0, finished: false });
  }, 10_000);

  test('a stop ends a wait at once', async () => {
    const given: ImportDeps = { ...deps(), sleep: () => new Promise<void>(() => {}) };
    sendFails = () => new RelayBusyError(30, 'https://relay.invalid');
    const { run } = await start(given, many());
    await settle();
    const out = JSON.parse((await importOwnExport(given, { stop: true })).content[0].text);
    await run;
    expect(out).toMatchObject({ stopped: 'user', imported: 0 });
  });

  test('with nothing running it says so, and needs no token', async () => {
    const out = JSON.parse((await importOwnExport(deps(), { stop: true })).content[0].text);
    expect(out).toMatchObject({ success: true, running: false });
  });
});

describe('a service that refuses every memory', () => {
  const run = async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const at = file(Array.from({ length: 40 }, (_v, i) => fact(i)));
    const preview = JSON.parse((await importOwnExport(deps(), { path: at })).content[0].text);
    return JSON.parse((await importOwnExport(deps(), { path: at, confirm_token: preview.confirm_token })).content[0].text);
  };

  test('two single refusals in a row end the run', async () => {
    sendFails = () => new WriteRejected('payload_undecodable');
    const out = await run();
    expect(sends).toBe(3);
    expect(out).toMatchObject({ complete: false, imported: 0, stopped: 'refused', not_stored: 2, not_yet_imported: 38 });
    expect(out.message).toContain('The memory service refused the memories.');
    expect(out.message).toContain('Keep the file and import it again');
  });
});

describe('the answer and the checks when a send goes wrong', () => {
  const run = async (given: ImportDeps, rows: unknown[]) => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const at = file(rows as never);
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return { preview, out: preview.preview ? JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text) : preview };
  };
  const boxes = (n: number) => Array.from({ length: n }, (_v, i) => fact(i, { text: `Fact number ${i}. ${'zzz '.repeat(400)}` }));

  test('what was sent and is not confirmed is not called "not imported"', async () => {
    const base = deps();
    let calls = 0;
    const { out } = await run(
      {
        ...base,
        send: async (...args) => {
          if (++calls === 1) throw new Error('the answer was lost');
          throw new ClientTooOld();
        },
      },
      boxes(30),
    );
    expect(out.unconfirmed).toBeGreaterThan(0);
    expect(out.message).toContain(`${out.unconfirmed} were sent and are not confirmed`);
    expect(out.message).not.toContain('30 are not');
  });

  test('a refused large batch is checked against the forgotten list again', async () => {
    const base = deps();
    let calls = 0;
    const { out } = await run(
      {
        ...base,
        send: async (records, payloads, blocked) => {
          if (++calls > 1) return base.send(records, payloads, blocked);
          forgotten.add({ id: 'zz', text: 'Fact number 3.' + ' zzz'.repeat(400) });
          throw Object.assign(new Error('refused'), { userOpNotSent: true });
        },
      },
      boxes(8),
    );
    expect(sent.map((p) => blobOf(p).text).filter((t: string) => t.startsWith('Fact number 3.'))).toEqual([]);
    expect(out).toMatchObject({ imported: 7, forgotten_left_out: 1 });
  });

  test('all free text of one memory is read together', async () => {
    const { preview } = await run(deps(), [fact(1, { text: 'The PIN code is', type: 'summary', metadata: { key_outcomes: ['4821'] } })]);
    expect(preview).toMatchObject({ sensitive_left_out: 1 });
  });

  test('an account that changed while it was read is said', async () => {
    const { preview } = await run({ ...deps(), existing: async () => ({ texts: [], pending: [], unreadable: 0, changed: true }) }, [fact(1)]);
    expect(preview.notes.join(' ')).toContain('changed while they were read');
  });
});

describe('a new run soon after a send', () => {
  const lastSend = () => path.join(dir, 'state', `import-last-send-${OWNER.toLowerCase()}`);
  const note = (text: string) => {
    fs.mkdirSync(path.dirname(lastSend()), { recursive: true });
    fs.writeFileSync(lastSend(), text);
  };
  /** A wait passes the time it asks for. */
  const timed = (): ImportDeps => ({ ...deps(), sleep: async (ms) => void (waits.push(ms), (clock += ms)) });
  const ask = async (given: ImportDeps) =>
    JSON.parse((await importOwnExport(given, { path: file([fact(1)]) })).content[0].text);

  test('the time of each send is written, and nothing else', async () => {
    await both(file([fact(1)]));
    expect(fs.readFileSync(lastSend(), 'utf8')).toBe(String(clock));
    expect(fs.statSync(lastSend()).mode & 0o777).toBe(0o600);
  });

  /** Reads of the account, each with the time. */
  const reading = (given: ImportDeps, reads: number[]): ImportDeps => ({
    ...given,
    existing: async () => (reads.push(clock), given.existing()),
  });
  const confirm = async (given: ImportDeps, at: string) => {
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return { preview, out: JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text) };
  };

  test('the preview does not wait, and says that it may not count everything yet', async () => {
    note(String(clock - 1_000));
    const out = await ask(timed());
    expect(out).toMatchObject({ preview: true, to_import: 1 });
    expect(out.notes).toContain('Some memories of the last import may not be counted yet.');
    expect(waits).toEqual([]);
    clock += 61_000;
    expect((await ask(timed())).notes).not.toContain('Some memories of the last import may not be counted yet.');
  });

  test('the run waits, then reads the account again, then sends', async () => {
    const start = clock;
    note(String(start - 5_000));
    const reads: number[] = [];
    const { out } = await confirm(reading(timed(), reads), file([fact(1)]));
    expect(out).toMatchObject({ complete: true, imported: 1 });
    expect(waits).toEqual([55_000]);
    expect(reads.slice(-1)[0]).toBeGreaterThanOrEqual(start + 55_000);
  });

  test('what the wait brought to light is not stored again', async () => {
    note(String(clock - 5_000));
    const base = timed();
    let visible = false;
    const given: ImportDeps = {
      ...base,
      sleep: async (ms) => void ((clock += ms), (visible = true)),
      existing: async () => ({ texts: visible ? [fact(1).text] : [], pending: [], unreadable: 0 }),
    };
    const { out } = await confirm(given, file([fact(1), fact(2)]));
    expect(out).toMatchObject({ imported: 1, already_in_your_account: 1, complete: true });
    expect(sent.map((p) => blobOf(p).text)).toEqual([fact(2).text]);
  });

  test('another send during the wait makes it wait again', async () => {
    note(String(clock - 5_000));
    let again = true;
    const given: ImportDeps = {
      ...deps(),
      sleep: async (ms) => {
        waits.push(ms);
        clock += ms;
        if (again) note(String(clock - 10_000));
        again = false;
      },
    };
    const { out } = await confirm(given, file([fact(1)]));
    expect(out).toMatchObject({ complete: true, imported: 1 });
    expect(waits).toEqual([55_000, 50_000]);
  });

  test('a send by another program after the first read also makes it wait', async () => {
    const given = timed();
    const at = file([fact(1)]);
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    let first = true;
    const racing: ImportDeps = {
      ...given,
      existing: async () => {
        if (first) note(String(clock));
        first = false;
        return given.existing();
      },
    };
    await importOwnExport(racing, { path: at, confirm_token: preview.confirm_token });
    expect(waits).toEqual([60_000]);
  });

  test('it waits in the background: the answer says so, and a stop ends the wait', async () => {
    note(String(clock - 1_000));
    answerAtOnce = true;
    const given: ImportDeps = { ...deps(), sleep: () => new Promise<void>(() => {}) };
    const { out } = await confirm(given, file([fact(1)]));
    expect(out).toMatchObject({ running: true, imported: 0 });
    expect(out.message).toContain('Waiting a moment until the last import is visible.');
    answerAtOnce = false;
    const stopped = JSON.parse((await importOwnExport(given, { stop: true })).content[0].text);
    expect(stopped).toMatchObject({ stopped: 'user', imported: 0, not_yet_imported: 1 });
    expect(sends).toBe(0);
  });

  // Any other program (this server, Hermes, the OpenClaw plugin) shows itself by the same file.
  const many = () =>
    file(Array.from({ length: 30 }, (_v, i) => fact(i, { text: `Fact number ${i}. ${'zzz '.repeat(400)}` })));
  const AGAIN = 'another program goes on sending an import';

  test('another program that begins to send between two writes stops the run', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const base = timed();
    const given: ImportDeps = {
      ...base,
      send: async (...args) => {
        const result = await base.send(...args);
        clock += 1;
        note(String(clock)); // while or after the first write
        clock += 1;
        return result;
      },
    };
    const { out } = await confirm(given, many());
    expect(out).toMatchObject({ stopped: 'other_sending', complete: false, not_stored: 0, unconfirmed: 0 });
    expect(out.message).toContain(AGAIN);
    expect(sends).toBe(1);
    expect(out.imported).toBe(sent.length);
    expect(out.not_yet_imported).toBe(30 - sent.length);
    // Its time stays: it is not written over.
    expect(fs.readFileSync(lastSend(), 'utf8')).toBe(String(clock - 1));
  });

  test('one that begins before the first write leaves nothing sent', async () => {
    const base = timed();
    const given: ImportDeps = {
      ...base,
      embed: async (text) => {
        note(String(clock));
        return base.embed(text);
      },
    };
    const { out } = await confirm(given, file([fact(1)]));
    expect(out).toMatchObject({ stopped: 'other_sending', imported: 0, not_yet_imported: 1 });
    expect(sends).toBe(0);
  });

  test('its own writes, one after the other, do not stop it', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const base = timed();
    const given: ImportDeps = { ...base, send: async (...args) => ((clock += 1000), base.send(...args)) };
    const { out } = await confirm(given, many());
    expect(out).toMatchObject({ complete: true, imported: 30 });
    expect(sends).toBeGreaterThan(1);
  });

  test('a finished run where everything was left out is a success with the true counts', async () => {
    const given: ImportDeps = {
      ...timed(),
      writtenMeanwhile: () => ({ stored: [{ text: fact(1).text, type: 'claim' }], pending: [] }),
    };
    const { out } = await confirm(given, file([fact(1)]));
    expect(out).toMatchObject({ success: true, finished: true, imported: 0, already_in_your_account: 1 });
    expect(sends).toBe(0);
  });

  test('the read directly before a send: nothing leaves, and nothing counts as failed', async () => {
    const given: ImportDeps = {
      ...timed(),
      // Asked after the run's earlier read of the file.
      writtenMeanwhile: () => (note(String(clock)), { stored: [], pending: [] }),
    };
    const { out } = await confirm(given, file([fact(1), fact(2)]));
    expect(out).toMatchObject({ stopped: 'other_sending', imported: 0, not_stored: 0, unconfirmed: 0, not_yet_imported: 2 });
    expect(sends).toBe(0);
  });

  test.each([
    ['forgotten meanwhile', (given: ImportDeps) => ({
      ...given,
      writtenMeanwhile: () => (forgotten.add({ id: fact(1).id, text: fact(1).text }), { stored: [], pending: [] }),
    }), { forgotten_meanwhile: 1 }],
    ['not to be stored', (given: ImportDeps) => ({
      ...given,
      encryptEmbedding: () => {
        throw new Error('too large');
      },
    }), { cannot_be_stored: 1 }],
  ])('a finished run with every memory %s is a success', async (_what, change, counts) => {
    const given: ImportDeps = change(timed());
    const preview = JSON.parse((await importOwnExport(given, { path: file([fact(1)]) })).content[0].text);
    const result = await importOwnExport(given, { path: file([fact(1)]), confirm_token: preview.confirm_token });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ success: true, finished: true, imported: 0, ...counts });
    expect(result.isError).toBeFalsy();
    expect(sends).toBe(0);
  });

  test('a preview does not write over a time in the future', async () => {
    const later = String(clock + 3_600_000);
    note(later);
    expect((await ask(timed())).preview).toBe(true);
    expect(fs.readFileSync(lastSend(), 'utf8')).toBe(later);
  });

  test.each([['a time in the future', () => String(clock + 3_600_000)], ['no time', () => 'soon']])(
    'with %s in the file the run waits 60 seconds once',
    async (_what, text) => {
      note(text());
      const { out } = await confirm(timed(), file([fact(1)]));
      expect(out).toMatchObject({ complete: true, imported: 1 });
      expect(waits).toEqual([60_000]);
    },
  );
});

describe('what the answer says', () => {
  test('an old refusal is not the reason of a later stop', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    let calls = 0;
    const base = deps();
    const given: ImportDeps = {
      ...base,
      send: async (...args) => {
        calls++;
        if (calls <= 2) throw new WriteRejected('payload_undecodable');
        if (calls === 3) return base.send(...args);
        throw new Error('quota_exceeded');
      },
    };
    const at = file(Array.from({ length: 40 }, (_v, i) => fact(i, { text: `Fact number ${i}. ${'zzz '.repeat(400)}` })));
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    const out = JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text);
    expect(out.stopped).toBe('quota_exceeded');
    expect(out.message).toContain("this month's limit is reached");
    expect(out.error).toBeUndefined();
  });

  test('more sensitive memories than are listed are counted', async () => {
    const out = await run({ path: file(Array.from({ length: 25 }, (_v, i) => fact(i, { text: `Card 4111 1111 1111 1111 number ${i}` }))) });
    expect(out.sensitive).toHaveLength(20);
    expect(out.sensitive_shown).toBe('20 of 25 shown');
  });

  test('text of a file that is not given by its path is not read', async () => {
    const out = await run({ content: '{"format":"totalreclaw-export","version":1,"facts":[{"id":"a","text":"one"}]}' });
    expect(out).toMatchObject({ error: 'invalid_input', imported: 0 });
  });
});

describe('a copy that would hand its content to the first one', () => {
  const summary = (metadata: Record<string, unknown>) => fact(2, { text: 'Door notes', type: 'summary', metadata });
  const untyped = (extra: Record<string, unknown> = {}) => ({ ...fact(1, { text: 'Door notes', ...extra }), type: undefined });

  test.each([
    ['sensitive on its own', {}, { key_outcomes: ['4111 1111 1111 1111'] }, 'sensitive_left_out'],
    ['sensitive only together with the first', { reasoning: 'The PIN code is' }, { key_outcomes: ['4821'] }, 'sensitive_left_out'],
    ['forgotten', {}, { key_outcomes: ['Allergic to peanuts since childhood'] }, 'forgotten_left_out'],
  ])('hands over nothing and is counted as left out: %s', async (_what, first, metadata, count) => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    forgotten.add({ id: 'zz', text: 'Allergic to peanuts since childhood' });
    const out = await both(file([untyped(first), summary(metadata)]));
    expect(out).toMatchObject({ imported: 1, [count]: 1, repeated_in_file: 0, other_details: 0, complete: false, finished: true });
    expect(blobOf(sent[0]).metadata?.key_outcomes).toBeUndefined();
  });
});

describe('the shared check for sensitive data, and what is too large', () => {
  test('a value split over two fields is found wherever they stand', async () => {
    const out = await run({
      path: file([fact(1, { text: 'My bank PIN code', entities: [{ name: 'Zed Bank', type: 'company', role: '4821' }] })]),
    });
    expect(out).toMatchObject({ sensitive_left_out: 1 });
  });

  test('a memory that is too large is left out before the check, and the preview says it', async () => {
    const huge = fact(1, { metadata: { note: `4111 1111 1111 1111 ${'zzz '.repeat(30_000)}` } });
    const out = await run({ path: file([huge, fact(2)]) });
    expect(out).toMatchObject({ preview: true, cannot_be_stored: 1, sensitive_left_out: 0, to_import: 1 });
  });
});

describe('a copy that cannot hand over what it holds', () => {
  const untyped = { ...fact(1, { text: 'Trip planning' }), type: undefined };

  test('a too long summary leaves the first one as it is', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const long = fact(2, { text: 'Trip planning', type: 'summary', metadata: { note: 'zzz '.repeat(30_000) } });
    const out = await both(file([untyped, long]));
    expect(out).toMatchObject({ imported: 1, cannot_be_stored: 1, complete: false, finished: true });
  });

  test('a sensitive episode does not give its day, and is counted as left out', async () => {
    plan = { tier: 'pro', limit: 3000, used: 0 };
    const at = (n: number, extra: Record<string, unknown>) => fact(n, { text: 'Went for a run', type: 'episode', ...extra });
    const out = await both(
      file([at(1, { created_at: undefined }), at(2, { created_at: '2025-03-01T10:00:00Z', reasoning: 'card 4111 1111 1111 1111' })]),
    );
    expect(out).toMatchObject({ imported: 1, sensitive_left_out: 1, repeated_in_file: 0, complete: false });
    expect(blobOf(sent[0]).created_at.slice(0, 10)).not.toBe('2025-03-01');
  });
});

describe('when the run cannot go on', () => {
  const lastSend = () => path.join(dir, 'state', `import-last-send-${OWNER.toLowerCase()}`);
  const confirm = async (given: ImportDeps, at: string) => {
    const preview = JSON.parse((await importOwnExport(given, { path: at })).content[0].text);
    return JSON.parse((await importOwnExport(given, { path: at, confirm_token: preview.confirm_token })).content[0].text);
  };

  test('a second read that fails gives its reason', async () => {
    fs.mkdirSync(path.dirname(lastSend()), { recursive: true });
    fs.writeFileSync(lastSend(), String(clock - 5_000));
    let reads = 0;
    const out = await confirm(
      {
        ...deps(),
        sleep: async (ms) => void (clock += ms),
        existing: async () => {
          if (++reads > 2) throw new Error('the service is not reachable');
          return { texts: [], pending: [], unreadable: 0 };
        },
      },
      file([fact(1)]),
    );
    expect(out).toMatchObject({ error: 'import_failed' });
    expect(out.message).toContain('the service is not reachable');
  });

  test('it waits three times at most', async () => {
    // A folder where the file should be: it can be neither read nor written.
    fs.mkdirSync(lastSend(), { recursive: true });
    const given: ImportDeps = { ...deps(), sleep: async (ms) => void (waits.push(ms), (clock += ms)) };
    const out = await confirm(given, file([fact(1)]));
    expect(waits).toHaveLength(3);
    expect(sends).toBe(0);
    expect(out).toMatchObject({ stopped: 'other_sending', imported: 0, not_yet_imported: 1 });
    expect(out.message).toContain('import the same file again later');
  });

  test('the time is written again while a send goes on', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let seen: string[] = [];
      const given: ImportDeps = {
        ...deps(),
        send: async (...args) => {
          for (let i = 0; i < 2; i++) {
            clock += 20_000;
            jest.advanceTimersByTime(20_000);
            seen.push(fs.readFileSync(lastSend(), 'utf8'));
          }
          return deps().send(...args);
        },
      };
      await confirm(given, file([fact(1)]));
      expect(seen).toEqual([String(clock - 20_000), String(clock)]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('every field of a memory is checked', () => {
  test.each([
    ['source_message_ids', { a: '4111 1111 1111 1111' }],
    ['source_message_ids', [{ a: '4111 1111 1111 1111' }]],
    ['source_message_ids', { '4111 1111 1111 1111': true }],
    ['subtype', { note: '4111 1111 1111 1111' }],
  ])('%s as %j', async (key, value) => {
    const out = await run({ path: file([fact(1, { metadata: { [key]: value } })]) });
    expect(out).toMatchObject({ sensitive_left_out: 1 });
  });
});
