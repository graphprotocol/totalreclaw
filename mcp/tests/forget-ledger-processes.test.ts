/**
 * @jest-environment node
 *
 * #1075: two processes and a restart share one forgotten list. Each step is its
 * own Node process that loads the BUILT modules (`npm run build` first).
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(ROOT, '..', 'tests', 'parity', 'fixtures', 'forget-ledger-python.sealed');
const PHRASE = `${'abandon '.repeat(11)}about`; // the public test phrase
const FACT = 'User wants to get a scuba diving certification';

/** A fresh server process: the list of the account, then `body`. */
function run(dir: string, body: string): any {
  const script = `
    const core = require('@totalreclaw/core');
    const { deriveKeys } = require('./dist/subgraph/crypto.js');
    const { sharedForgottenList } = require('./dist/forget/ledger.js');
    const { AccountForgottenList } = require('./dist/forget/account-list.js');
    const { isForgotten } = require('./dist/forget/write-path.js');
    const { encryptionKey } = deriveKeys(${JSON.stringify(PHRASE)});
    const eoa = core.deriveEoa(${JSON.stringify(PHRASE)}).address;
    const list = new AccountForgottenList(() => sharedForgottenList(${JSON.stringify(dir)}, eoa, encryptionKey, () => core));
    const capture = (text) => !isForgotten(core, list, { text, embedding: null });
    const out = (() => { ${body} })();
    process.stdout.write(JSON.stringify(out));
  `;
  return JSON.parse(execFileSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' }));
}

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'tr-ledger-'));

test('what one process forgets, another one does not capture, also after a restart', () => {
  const dir = tmp();
  expect(run(dir, `return capture(${JSON.stringify(FACT)});`)).toBe(true);
  run(dir, `list.add({ id: 'a', text: ${JSON.stringify(FACT)} }); return list.isSaved();`);
  expect(run(dir, `return [capture(${JSON.stringify(FACT)}), capture('User drinks oat milk'), list.size];`)).toEqual([false, true, 1]);
});

test('a list written by the Python client is used, added to and kept', () => {
  const dir = tmp();
  const { deriveEoa } = require('@totalreclaw/core');
  const eoa = deriveEoa(PHRASE).address.toLowerCase();
  fs.copyFileSync(FIXTURE, path.join(dir, `forget-ledger-${eoa}.sealed`));
  expect(run(dir, `return capture(${JSON.stringify(FACT)});`)).toBe(false);
  run(dir, `list.add({ id: 'mcp', text: 'User drinks oat milk' }); return list.isSaved();`);
  expect(run(dir, `return list.entries().map((e) => e.id);`)).toEqual(['py-0', 'py-1', 'mcp']);
});

test('a list that cannot be read lets saves go on and says so', () => {
  const dir = tmp();
  const { deriveEoa } = require('@totalreclaw/core');
  fs.writeFileSync(path.join(dir, `forget-ledger-${deriveEoa(PHRASE).address.toLowerCase()}.sealed`), 'broken');
  const [stored, answer] = run(dir, `
    const { withForgottenCheck } = require('./dist/forget/account-list.js');
    const stored = capture(${JSON.stringify(FACT)});
    return [stored, withForgottenCheck({ content: [{ type: 'text', text: '{"success":true}' }] }, list).content[0].text];
  `);
  expect(stored).toBe(true);
  expect(JSON.parse(answer).forgotten_check).toMatch(/cannot be read/);
});
