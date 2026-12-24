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
  const remember = body('rememberSubgraph');
  const debrief = body('handleDebriefSubgraph');

  test('explicit remember asks before the sensitive-data screen', () => {
    expect(remember.indexOf('forgottenOf(state).gate.check(')).toBeGreaterThan(0);
    expect(remember.indexOf('forgottenOf(state).gate.check(')).toBeLessThan(remember.indexOf('screenExplicit('));
  });

  test('the poller path drops a hit before anything is judged or replaced', () => {
    const at = remember.indexOf('internalAuto && checkWrite(');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(remember.indexOf('decideAutoItem('));
  });

  test('remember checks again right before the submit', () => {
    // Each send, also a second one, first drops what is forgotten by then.
    // Behaviour in forget-write-path.test.ts; here only that it is used.
    expect(remember).toContain('await sendFactGroups({');
    expect(remember).toMatch(/send: \(keep, blocked\) =>\s+sendTracked\([\s\S]*?\{ blocked \},/);
  });

  test('both debrief branches clean the summary and check again before the submit', () => {
    expect(debrief.match(/prepareSummary\(/g)).toHaveLength(2);
    rightBefore(debrief, 'forgotten()', 'await sendTracked(state, [factPayload]');
    rightBefore(debrief, 'mustDrop(', 'sendTracked(state, kept.map(');
  });

  test("each fact group carries the user's yes, and starts before the contradiction tombstones", () => {
    expect(remember).toContain('exemptIds: forgetState.get(item)?.exemptIds');
    expect(remember).toContain('releaseIds: forgetState.get(item)?.releaseIds');
    const start = remember.indexOf('const groupStart = pendingPayloads.length');
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(remember.indexOf("queueTombstone(decision.existingFactId, 'mcp_contradiction')"));
    // The explicit path releases before a store only for a row that is stored already.
    expect(remember).not.toContain('.list.remove(');
    expect(remember.match(/releaseStored\(/g)).toHaveLength(1);
    expect(remember).toMatch(/action === 'already_stored'\) \{\s+releaseStored\(/);
  });

  test('the reason goes to the question and to the last check, and an automatic one can be dropped', () => {
    expect(remember).toContain('forgottenOf(state).gate.check(item.text, gateEmbedding, confirmToken, item.reasoning)');
    const group = remember.slice(remember.indexOf('factGroups.push({'));
    expect(group).toContain('reasoning: item.reasoning,');
    expect(group).toContain('dropReason: () => {');
    expect(group).toContain('start: groupStart,');
  });

  test('a replace two facts share: each names it, and the count stays while one is kept', () => {
    expect(remember).toContain('needs: sharedTombstones(');
    expect(remember).toContain('!pendingFactMeta.some((m) => m.replacedFactId === g.replaceId)');
  });

  test('no 0x is cut off a base64 embedding', () => {
    expect(body('loadDedupCandidates')).toContain('decryptEmbedding(c.encryptedEmbedding, state.encryptionKey)');
    expect(src).not.toMatch(/encryptedEmbedding\.startsWith\(/);
  });

  test('the forget reads the embedding as written, and marks the target before its first await', () => {
    const forgetBody = body('handleForgetSubgraph');
    expect(forgetBody).toContain('decryptEmbedding: (enc) => decryptEmbedding(enc, state.encryptionKey)');
    expect(forgetBody).toContain('isRemoved: (id) => recentWrites.hides(');
    // Outside the queued closure, so before any of its awaits.
    expect(forgetBody).toMatch(
      /const release = recentWrites\.markRemoving\(state\.smartAccountAddress, \[factId\]\);\s+return oneForgetAtATime\(\(\) => forgetNow\(\)\)\.finally\(release\);/,
    );
  });

  test('each account has its own list, so a swap carries nothing over', () => {
    expect(src).toContain('new WeakMap<SubgraphState,');
  });
});

describe('the shared forgotten list (#1075)', () => {
  test('the list of this server is the account file', () => {
    expect(src).toContain('const list = new AccountForgottenList(() => savedListOf(state));');
    expect(src).toContain('return sharedForgottenList(');
    expect(body('subgraphBundle').match(/withForgottenCheck\(/g)).toHaveLength(2);
  });

  test('a forget says when the list could not be saved', () => {
    const forget = body('handleForgetSubgraph');
    expect(forget).toContain('const { list } = forgottenOf(state);');
    expect(forget).toContain('const saved = list.isSaved();');
    expect(forget).toContain('withListState(');
  });
});

describe('forget (spec sections 3 and 4)', () => {
  const forget = body('handleForgetSubgraph');

  test('goes through the sweep, one batch, and drops the memory context cache', () => {
    expect(forget).toContain('completeForget(');
    expect(forget).toContain('...forgetQuotaFields(result.reason, billingCache)');
    expect(forget).toContain('submit: (payloads) => sendTracked(state, payloads)');
    expect(forget).toContain('recentWrites.pendingFor(state.smartAccountAddress)');
    expect(forget).toContain('recentWrites.markRemoving(state.smartAccountAddress, ids)');
    expect(forget.indexOf('invalidateMemoryContextCache()')).toBeGreaterThan(forget.indexOf('completeForget('));
    expect(forget).not.toContain('submitFactForState');
  });
});

describe('decision log (#1020)', () => {
  test('a forget removes the rows of what it removed', () => {
    const forget = body('handleForgetSubgraph');
    expect(forget).toContain(
      "if (lookup === 'inactive') removeDecisionRows({ ids: [factId], owner: state.smartAccountAddress })",
    );
    expect(forget).toContain('...result.also_removed');
    expect(forget).toContain('text: listed?.text');
    expect(forget.indexOf('...result.also_removed')).toBeGreaterThan(forget.indexOf('completeForget('));
  });

  test('old rows are encrypted when credentials become active', () => {
    expect(src).toContain('sealDecisionLog(next.encryptionKey)');
  });
});
