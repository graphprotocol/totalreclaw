/** An UPDATE is asked about once more before it replaces a stored memory. */
import fs from 'fs';
import path from 'path';

import { areSeparate, newBudget, type JudgeComplete } from '../src/extraction/same-fact-judge';
import { decideAutoItem, type AutoCore } from '../src/subgraph/auto-remember';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('@totalreclaw/core') as unknown as AutoCore;
const vectors = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../tests/parity/fixtures/same-fact-judge-v1.json'), 'utf8'),
).update_check;

const OLD = { id: 'old-1', text: 'Ana sees the dentist on 3 March', embedding: [1, 0, 0], pinned: false, source: 'user' };
const NEW = { text: 'Ana sees the dentist on 9 June', embedding: [0.9, 0.3, 0], source: 'user' };

/** Answers the judge with `relation` and the second question with `check`. */
const llm = (relation: string, check: string | null): { complete: JudgeComplete; asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    complete: async (req) => {
      const second = req.system.includes('check a deletion');
      asked.push(second ? 'check' : 'relation');
      return second ? check : JSON.stringify({ relation });
    },
  };
};

const run = (complete: JudgeComplete, budget = newBudget()) =>
  decideAutoItem({ core, loadCandidates: async () => [OLD], complete, budget }, NEW, 0.85);

describe('second question about an UPDATE', () => {
  it('SEPARATE keeps both', async () => {
    const m = llm('UPDATE', '{"check":"SEPARATE"}');
    const budget = newBudget();
    expect(await run(m.complete, budget)).toEqual({ kind: 'store' });
    expect(m.asked).toEqual(['relation', 'check']);
    expect(budget.superseded).toBe(0);
  });

  it.each([['{"check":"CHANGED"}'], ['{"check":"COVERED"}'], ['no idea'], [null]])('%s replaces as before', async (check) => {
    expect(await run(llm('UPDATE', check).complete)).toEqual({ kind: 'store', supersedeId: 'old-1' });
  });

  it('is asked for UPDATE only', async () => {
    const m = llm('NEGATION', '{"check":"SEPARATE"}');
    await run(m.complete);
    expect(m.asked).toEqual(['relation']);
  });

  it('has its own cap of 4 in a cycle and takes no judge call', async () => {
    const m = llm('UPDATE', '{"check":"CHANGED"}');
    const budget = newBudget();
    for (let i = 0; i < 6; i++) await areSeparate(core, m.complete, 'a', 'b', budget);
    expect(m.asked).toHaveLength(4);
    expect(budget.calls).toBe(0);
  });

  it('is not asked after the cycle deadline', async () => {
    const m = llm('UPDATE', '{"check":"SEPARATE"}');
    expect(await areSeparate(core, m.complete, 'a', 'b', newBudget(() => 0), { now: () => 20_000 })).toBe(false);
    expect(m.asked).toEqual([]);
  });

  it('remembers a SEPARATE pair for the cycle, past the cap', async () => {
    const m = llm('UPDATE', '{"check":"SEPARATE"}');
    const budget = newBudget();
    await areSeparate(core, m.complete, 'a', 'b', budget);
    budget.updateChecks = 4;
    expect(await areSeparate(core, m.complete, 'a', 'b', budget)).toBe(true);
    expect(m.asked).toHaveLength(1);
  });

  it('logs why a question got no answer, without the texts', async () => {
    const logs: string[] = [];
    const opts = { id: 'id-7', log: (l: string) => logs.push(l) };
    await areSeparate(core, llm('UPDATE', 'no idea').complete, 'secret a', 'secret b', newBudget(), opts);
    await areSeparate(core, llm('UPDATE', null).complete, 'a', 'b', newBudget(() => 0), { ...opts, now: () => 19_600 });
    expect(logs.join()).toMatch(/reason=no_answer id=id-7.*reason=deadline id=id-7/);
    expect(logs.join()).not.toContain('secret');
  });

  it('reads the shared answers', () => {
    for (const v of vectors.parse) expect(JSON.parse(core.parseUpdateCheck(v.raw))).toBe(v.expected);
    for (const v of vectors.prompt) {
      expect(JSON.parse(core.updateCheckPrompt(v.existing, v.candidate))).toEqual({ system: v.system, user: v.user });
    }
  });
});
