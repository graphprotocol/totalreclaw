/**
 * The import of our own export files.
 * Run with: `npx tsx import/import-own.test.ts`
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TOO_LARGE } from '../billing/too-old.js';
import { toFileContent, type ExportedFact } from '../cli/export-format.js';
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

function world(over: Partial<OwnImportDeps> = {}, forgotten: Array<{ id: string; text: string }> = []): World {
  const w = { records: [] as NewRecord[], sends: 0, stored: [] as string[] } as World;
  w.deps = {
    core: guardCore() as unknown as OwnImportDeps['core'],
    guard: guardCore(),
    stateDir,
    plan: async () => ({ tier: 'free', limit: 250, used: 0 }),
    existing: async () => ({ texts: w.stored, unreadable: 0 }),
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
    cannotSave: () => undefined,
    say: () => {},
    ...over,
  };
  return w;
}

const run = (w: World, file: string, args: Partial<Parameters<typeof importOwnExport>[1]> = { yes: true }) =>
  importOwnExport(w.deps, { path: file, ...args });

const many = Array.from({ length: 70 }, (_, i) => fact(i + 1));
const manyFile = write('many.json', many);

// Nothing is written without a yes.
{
  const w = world();
  const preview = await run(w, manyFile, {});
  assert.equal(preview.preview, true);
  assert.equal(preview.to_import, 70);
  assert.equal(w.sends, 0);
  assert.match(preview.message, /run the command again with --yes/);
  const declined = await run(w, manyFile, { confirm: async () => false });
  assert.equal(declined.message, 'Nothing was imported.');
  assert.equal(w.sends, 0);
  const dry = await run(w, manyFile, { yes: true, dryRun: true });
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
  const named = await run(w, file, { yes: true, includeSensitive: [3] });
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
  assert.match(res.message, /Keep the file and import it again\./);
}

// One memory the relay refuses does not cost its batch or the rest of the file.
{
  const w = world({
    send: async (payloads, beforeSend) => {
      beforeSend();
      return payloads.length === 30
        ? { success: false, txHash: '0x1', errors: [TOO_LARGE], stored: payloads.slice(1), unsure: [] }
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
  assert.match(res.message, /Keep the file and import it again\./);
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

fs.rmSync(dir, { recursive: true, force: true });
console.log('ALL TESTS PASSED');
