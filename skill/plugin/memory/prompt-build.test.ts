/** `before_prompt_build` can fire again for one run (#1016). */
import assert from 'node:assert/strict';
import { createOncePerRun, recallQuery } from './prompt-build.js';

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

console.log('ok - prompt-build');
