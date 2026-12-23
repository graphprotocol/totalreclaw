/**
 * The pasted phrase is not echoed in the interactive import (#984).
 *
 * Run with: npx tsx pairing/onboarding-hidden-input.test.ts
 */
import * as assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { buildDefaultIo } from './onboarding-cli.js';

// Public BIP-39 test vector.
const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow';

function terminal() {
  const input = new PassThrough() as unknown as NodeJS.ReadStream;
  const output = new PassThrough() as unknown as NodeJS.WriteStream;
  Object.assign(input, { isTTY: true, setRawMode: () => input });
  Object.assign(output, { isTTY: true, columns: 80 });
  let shown = '';
  output.on('data', (d) => { shown += d; });
  const type = (text: string) => setImmediate(() => { for (const c of text) input.push(c); });
  return { input, output, type, shown: () => shown };
}

test('a phrase typed at the hidden prompt is not echoed, and does not reach the next question', async () => {
  const t = terminal();
  const io = buildDefaultIo(t.input, t.output);
  t.type('2\r');
  assert.equal(await io.ask('Choice: '), '2');
  t.type(`${PHRASE}\r`);
  assert.equal(await io.askHidden('Phrase: '), PHRASE);
  t.type('yes\r');
  assert.equal(await io.ask('Next: '), 'yes');
  io.close();
  for (const word of new Set(PHRASE.split(' '))) assert.ok(!t.shown().includes(word), `"${word}" was shown`);
  assert.match(t.shown(), /Phrase: /);
});
