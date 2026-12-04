/**
 * decisions.jsonl lookups accept both fact-id forms (DataEdge V1 bare id, V2
 * `<owner>:<id>`): rows written on V2 before ids were normalized hold the
 * composite form, new rows hold the payload id.
 *
 * Run with: npx tsx contradiction/fact-id-ledger.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-fact-id-ledger-'));
process.env.TOTALRECLAW_STATE_DIR = stateDir;

const { findLoserClaimInDecisionLog, maybeWriteFeedbackForPin, feedbackLogPath } = await import('./contradiction-sync.js');

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  const n = passed + failed + 1;
  if (cond) {
    console.log(`ok ${n} - ${name}`);
    passed++;
  } else {
    console.error(`not ok ${n} - ${name}`);
    failed++;
    process.exitCode = 1;
  }
}
function eq<T>(actual: T, expected: T, name: string): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) console.error(`  expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  check(ok, name);
}

const OWNER = '0xAbC0000000000000000000000000000000000001';
const OWNER_LC = OWNER.toLowerCase();
const ID = '11111111-2222-4333-8444-555555555555';
const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';

{
  const row = {
    ts: 1,
    entity_id: 'e',
    new_claim_id: ID2,
    existing_claim_id: `${OWNER_LC}:${ID}`, // written on V2 before ids were normalized
    similarity: 0.9,
    action: 'supersede_existing',
    winner_score: 1,
    loser_score: 0.5,
    loser_claim_json: '{"t":"old"}',
    mode: 'active',
  };
  fs.writeFileSync(path.join(stateDir, 'decisions.jsonl'), JSON.stringify(row) + '\n');
  eq(findLoserClaimInDecisionLog(ID, OWNER), '{"t":"old"}', 'ledger: a payload id finds a row written with the composite id');
  eq(findLoserClaimInDecisionLog(`${OWNER_LC}:${ID}`, OWNER), '{"t":"old"}', 'ledger: the composite id finds it too');
  eq(findLoserClaimInDecisionLog(ID2, OWNER), null, 'ledger: another id finds nothing');
  const row2 = { ...row, existing_claim_id: ID };
  fs.writeFileSync(path.join(stateDir, 'decisions.jsonl'), JSON.stringify(row2) + '\n');
  eq(findLoserClaimInDecisionLog(`${OWNER_LC}:${ID}`, OWNER), '{"t":"old"}', 'ledger: a bare row is found by the composite id');
  // Pin feedback matches by either form (no component breakdown here, so no entry is written, but no throw).
  const entry = await maybeWriteFeedbackForPin(ID, 'pinned', 2, { info: () => {}, warn: () => {} }, OWNER);
  check(entry === null && !fs.existsSync(feedbackLogPath()), 'ledger: feedback lookup with an owner does not throw');
}


fs.rmSync(stateDir, { recursive: true, force: true });
console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
