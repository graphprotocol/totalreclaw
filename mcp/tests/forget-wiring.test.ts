/**
 * #934: every managed write path of index.ts is guarded, and forget goes through
 * the sweep. index.ts boots a stdio server on import, so this checks the source.
 */

import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf-8');

function body(fn: string): string {
  const start = src.indexOf(`function ${fn}(`);
  expect(start).toBeGreaterThan(0);
  return src.slice(start, src.indexOf('\n}\n', start));
}

/** `check` comes before `submit`, with no `await` between them. */
function rightBefore(code: string, check: string, submit: string): void {
  const from = code.lastIndexOf(check, code.indexOf(submit));
  expect(from).toBeGreaterThan(0);
  const between = code.slice(from, code.indexOf(submit));
  expect(between.replace(/\/\/.*$/gm, '')).not.toMatch(/\bawait\b/);
}

describe('write guards (spec section 5)', () => {
  const remember = body('handleRememberSubgraph');
  const debrief = body('handleDebriefSubgraph');

  test('explicit remember asks before the sensitive-data screen', () => {
    expect(remember.indexOf('forgottenGate.check(')).toBeGreaterThan(0);
    expect(remember.indexOf('forgottenGate.check(')).toBeLessThan(remember.indexOf('screenExplicit('));
  });

  test('the poller path drops a hit before anything is judged or replaced', () => {
    const at = remember.indexOf('internalAuto && checkWrite(');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(remember.indexOf('decideAutoItem('));
  });

  test('remember checks again right before the submit', () => {
    // Each send, also a second one, first drops what is forgotten by then.
    rightBefore(remember, 'forgotten: nowForgotten', 'sendTracked(');
    rightBefore(remember, 'mustDrop(', 'await sendUnblocked({');
  });

  test('both debrief branches clean the summary and check again before the submit', () => {
    expect(debrief.match(/cleanNewSummary\(/g)).toHaveLength(2);
    rightBefore(debrief, 'mustDrop(', 'await sendTracked(state, [factPayload]');
    rightBefore(debrief, 'mustDrop(', 'sendTracked(state, kept.map(');
  });

  test('an account swap clears what was forgotten', () => {
    const reset = body('resetPerAccountState');
    expect(reset).toContain('forgottenList.clear()');
    expect(reset).toContain('forgottenGate.clear()');
  });
});

describe('forget (spec sections 3 and 4)', () => {
  const forget = body('handleForgetSubgraph');

  test('goes through the sweep, one batch, and drops the memory context cache', () => {
    expect(forget).toContain('completeForget(');
    expect(forget).toContain('submit: (payloads) => sendTracked(state, payloads)');
    expect(forget).toContain('recentWrites.pendingFor(state.smartAccountAddress)');
    expect(forget).toContain('recentWrites.markRemoving(state.smartAccountAddress, ids)');
    expect(forget.indexOf('invalidateMemoryContextCache()')).toBeGreaterThan(forget.indexOf('completeForget('));
    expect(forget).not.toContain('submitFactForState');
  });
});
