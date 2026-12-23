/** `before_prompt_build` can fire again for one run (#1016). */
import assert from 'node:assert/strict';
import { createOncePerRun, keepNoticesUnlessDelivered, recallQuery } from './prompt-build.js';

assert.equal(recallQuery({ prompt: 'history\n\nquestion', currentUserMessage: 'question' }), 'question');
assert.equal(recallQuery({ prompt: 'question' }), 'question');
// No text request: never the history.
assert.equal(recallQuery({ prompt: 'history', currentUserMessage: '' }), '');
assert.equal(recallQuery(undefined), '');

let built = 0;
const build = async () => `block ${++built}`;
const once = createOncePerRun<string>(2);
const ctx = (runId?: string, sessionKey = 's1') => ({ runId, sessionKey });

// A retry of one run gets the same block, also while the first is still running.
const [a, b] = await Promise.all([once({}, ctx('r1'), build), once({}, ctx('r1'), build)]);
assert.deepEqual([a, b, built], ['block 1', 'block 1', 1]);
// The message id wins over the run id and stays the same across rebuilds.
assert.equal(await once({ currentUserMessageId: 'm1' }, ctx('r2'), build), 'block 2');
assert.equal(await once({ currentUserMessageId: 'm1' }, ctx('r3'), build), 'block 2');
// Another session or run is built on its own.
assert.equal(await once({}, ctx('r1', 's2'), build), 'block 3');
// Without any id there is nothing to match on.
assert.equal(await once({}, ctx(), build), 'block 4');
assert.equal(await once({}, ctx(), build), 'block 5');
// Old runs are dropped.
assert.equal(await once({}, ctx('r1'), build), 'block 6');

// A build with no block, or one that fails, is not kept.
const again = createOncePerRun<string | undefined>();
assert.equal(await again({}, ctx('e1'), async () => undefined), undefined);
assert.equal(await again({}, ctx('e1'), build), 'block 7');
await assert.rejects(again({}, ctx('e2'), async () => Promise.reject(new Error('down'))));
assert.equal(await again({}, ctx('e2'), build), 'block 8');

// Notices stay used only when the block reaches the model in time.
async function restored(result: () => Promise<string | undefined>, ms: number): Promise<boolean> {
  let back = false;
  let t = 0;
  await keepNoticesUnlessDelivered(
    (keep) => {
      keep(() => (back = true));
      t += ms;
      return result();
    },
    () => t,
  ).catch(() => {});
  return back;
}
assert.equal(await restored(async () => 'block', 100), false);
assert.equal(await restored(async () => 'block', 15_000), true);
assert.equal(await restored(async () => undefined, 100), true);
assert.equal(await restored(async () => Promise.reject(new Error('down')), 100), true);

// The session id as run id (paired nodes, cron) does not tell turns apart.
const lasting = createOncePerRun<string>();
const bySession = { runId: 'sid', sessionId: 'sid', sessionKey: 's1' };
assert.notEqual(await lasting({}, bySession, build), await lasting({}, bySession, build));
const normal = { runId: 'r9', sessionId: 'sid', sessionKey: 's1' };
assert.equal(await lasting({}, normal, build), await lasting({}, normal, build));

// A kept block lives five minutes at most.
let clock = 0;
const timed = createOncePerRun<string>(32, () => clock);
const first = await timed({}, ctx('t1'), build);
clock = 5 * 60_000 - 1;
assert.equal(await timed({}, ctx('t1'), build), first);
clock = 5 * 60_000;
assert.notEqual(await timed({}, ctx('t1'), build), first);

// A build that says its search failed is not kept.
const unsure = createOncePerRun<string>();
const bad = await unsure({}, ctx('f1'), async (dontKeep) => (dontKeep(), 'digest only'));
assert.equal(bad, 'digest only');
assert.notEqual(await unsure({}, ctx('f1'), build), bad);

console.log('ok - prompt-build');
