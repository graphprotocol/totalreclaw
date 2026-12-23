/**
 * The local decision log holds no readable memory text (#1020).
 *
 * Run with: npx tsx contradiction/decision-log.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-decision-log-'));
process.env.TOTALRECLAW_STATE_DIR = stateDir;

const { appendDecisionLog, sealDecisionLog, removeDecisionRows, findLoserClaimInDecisionLog, decisionsLogPath } =
  await import('./contradiction-sync.js');
const { decrypt } = await import('../crypto/vault-crypto.js');

let passed = 0;
let failed = 0;
function check(cond: boolean, name: string): void {
  if (cond) {
    console.log(`ok ${++passed + failed} - ${name}`);
  } else {
    console.error(`not ok ${passed + ++failed} - ${name}`);
    process.exitCode = 1;
  }
}

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const open = (enc: string): string => decrypt(enc, KEY);
const OWNER = '0x1234567890abcdef1234567890abcdef12345678';
const CLAIM = JSON.stringify({ t: 'MARKER the old memory', c: 'pref' });
const file = decisionsLogPath();

function entry(loser: string, winner: string, text?: string) {
  return {
    ts: 1_777_000_000,
    entity_id: 'e',
    new_claim_id: winner,
    existing_claim_id: loser,
    similarity: 0.5,
    action: 'supersede_existing' as const,
    mode: 'active' as const,
    ...(text ? { loser_claim_json: text } : {}),
  };
}
const plain = (loser: string, winner: string): string => `${JSON.stringify(entry(loser, winner, CLAIM))}\n`;
const read = (): string => fs.readFileSync(file, 'utf-8');
const rows = (): any[] => read().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const clear = (): void => fs.rmSync(file, { force: true });

// -- writing ----------------------------------------------------------------
await appendDecisionLog(entry('old', 'new', CLAIM), KEY);
check(!read().includes('MARKER') && !read().includes('loser_claim_json'), 'append: no readable text');
check(open(rows()[0].loser_claim_enc) === CLAIM, 'append: the text is there, encrypted');
check((fs.statSync(file).mode & 0o777) === 0o600, 'append: the file is 0600');

clear();
await appendDecisionLog(entry('old', 'new', CLAIM));
check(!read().includes('MARKER') && !('loser_claim_enc' in rows()[0]), 'append without a key: the text is left out');

fs.writeFileSync(file, plain('a', 'b'));
await appendDecisionLog(entry('c', 'd'), KEY);
check(!read().includes('MARKER') && open(rows()[0].loser_claim_enc) === CLAIM, 'append: encrypts older rows');

// -- sealing ----------------------------------------------------------------
fs.writeFileSync(file, `${plain('a', 'b')}{"something":"else"}\n{"action":"x","loser_claim_json":"MARK\n`);
sealDecisionLog(KEY);
check(!read().includes('MARK'), 'seal: no readable text, also not in a torn row');
check(read().split('\n')[1] === '{"something":"else"}', 'seal: other rows stay');
check(fs.readdirSync(stateDir).join() === 'decisions.jsonl', 'seal: no temporary file left');
const before = fs.statSync(file).ino;
sealDecisionLog(KEY);
check(fs.statSync(file).ino === before, 'seal: nothing to do, no rewrite');

clear();
sealDecisionLog(KEY);
check(!fs.existsSync(file), 'seal: no file, none made');

// -- pin recovery -----------------------------------------------------------
await appendDecisionLog(entry('old', 'new', CLAIM), KEY);
check(findLoserClaimInDecisionLog('old', OWNER, open) === CLAIM, 'recovery: reads an encrypted row');
clear();
fs.writeFileSync(file, plain('old', 'new'));
check(findLoserClaimInDecisionLog('old', OWNER, open) === CLAIM, 'recovery: reads an older row');
clear();
await appendDecisionLog(entry('old', 'new', CLAIM), OTHER_KEY);
check(findLoserClaimInDecisionLog('old', OWNER, open) === null, 'recovery: nothing for a row of another key');

// -- forget -----------------------------------------------------------------
fs.writeFileSync(
  file,
  plain('gone', 'x') + plain('y', 'gone') + plain(`${OWNER}:gone`, 'z') + plain('keep', 'also-keep'),
);
removeDecisionRows(['gone'], OWNER);
check(rows().map((r) => r.existing_claim_id).join() === 'keep', 'forget: removes loser and winner rows, both id forms');

// -- wiring -----------------------------------------------------------------
const here = path.dirname(fileURLToPath(import.meta.url));
const src = (name: string): string => fs.readFileSync(path.join(here, '..', name), 'utf-8');
check(src('index.ts').includes('sealDecisionLog(encryptionKey)'), 'wiring: old rows are encrypted when keys are derived');
check(src('cli/tr-cli.ts').includes('removeDecisionRows([factId], ctx.walletAddress)'), 'wiring: tr forget removes rows');
check(src('memory/pin.ts').includes('findLoserClaimInDecisionLog(factId, deps.owner, '), 'wiring: pin recovery decrypts');

fs.rmSync(stateDir, { recursive: true, force: true });
console.log(`\n# ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
