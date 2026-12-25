/**
 * What `tr forget` prints and how it exits (#934).
 * Run with: npx tsx cli/tr-cli-forget-report.test.ts
 */
import assert from 'node:assert/strict';
import { reportForget } from './forget-report.js';
import { forgetNotFoundResponse } from '../forget/shims.js';

const run = (result: Record<string, unknown>, json = false) => {
  const lines: string[] = [];
  process.exitCode = 0;
  const error = reportForget(result, 'f-1', json, (line) => lines.push(line));
  const code = process.exitCode;
  process.exitCode = 0;
  return { error, code, out: lines.join('\n') };
};

const done = run({ deleted: true, complete: true, user_note: 'Removed.' });
assert.deepEqual([done.error, done.code], [null, 0]);
const part = run({ deleted: true, complete: false, user_note: 'Some is left.', list_dropped: 2 });
assert.deepEqual([part.error, part.code], [null, 1]);
assert.match(part.out, /incomplete[\s\S]*Some is left[\s\S]*2 oldest/);
assert.equal(run({ deleted: true, complete: false }, true).code, 1);
assert.match(run({ deleted: false, not_found: true, error: 'Memory not found', next_step: 'Use memory_search.' }).error!, /Memory not found\. Use memory_search/);
assert.match(run({ deleted: false, confirmation_required: 'pinned_forget' }).error!, /pinned/);
assert.match(run({ deleted: false, reason: 'quota', user_note: 'Nothing was removed.' }).error!, /allowance/);
// What is meant for an agent is not printed to a person.
const gone = run({
  deleted: false, not_found: true, error: 'Memory not found',
  next_step: JSON.parse(forgetNotFoundResponse('f-1', 'inactive').content[0].text).next_step,
}).error!;
assert.match(gone, /already forgotten or replaced\.$/);
assert.doesNotMatch(gone, /your own notes|Do not save a note|search again|new id/);
console.log('ok - tr forget report');
