/**
 * #928: a MEMORY.md written by an earlier release must get the new banner on
 * the next load, without losing the user's own content.
 *
 * Run with: npx tsx memory-banner.test.ts
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureMemoryHeaderFile } from './fs-helpers.js';
import { MEMORY_HEADER, upgradeMemoryBanner } from './memory-banner.js';
import { STALE_BANNERS } from './memory-banner-legacy.js';

let failures = 0;
let n = 0;
function assert(cond: boolean, name: string): void {
  n++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok' : 'not ok'} ${n} - ${name}`);
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-banner-'));
let ws = 0;
function load(initial: string): { result: string; content: string } {
  const dir = path.join(TMP, `ws-${ws++}`);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'MEMORY.md');
  fs.writeFileSync(file, initial);
  const result = ensureMemoryHeaderFile(dir, MEMORY_HEADER, undefined, upgradeMemoryBanner);
  return { result, content: fs.readFileSync(file, 'utf-8') };
}

const USER = '> my own quoted note\n\n## Project notes\n- keep this line\n';

assert(MEMORY_HEADER.includes('`memory_save`'), 'the banner names the memory_save tool');

for (const [i, stale] of STALE_BANNERS.entries()) {
  const old = `# Memory\n\n${stale.join('\n')}\n\n`;
  const { result, content } = load(old + USER);
  assert(result === 'updated', `old banner ${i}: reported as updated`);
  assert(content === MEMORY_HEADER + USER, `old banner ${i}: replaced, user content kept byte for byte`);
  assert(load(content).result === 'unchanged', `old banner ${i}: second load changes nothing`);

  const crlf = load((old + USER).replace(/\n/g, '\r\n'));
  assert(
    crlf.content === (MEMORY_HEADER + USER).replace(/\n/g, '\r\n'),
    `old banner ${i}: CRLF file is upgraded and stays CRLF`,
  );
}

{
  const stale = STALE_BANNERS[0].join('\n');
  // A line the user added inside the quote block survives.
  const added = load(`# Memory\n\n${stale}\n> also: deploys are on Fridays\n\n${USER}`);
  assert(added.content.includes('> also: deploys are on Fridays\n'), 'line added to the quote block is kept');
  assert(!added.content.includes('tr remember'), 'and the stale instruction is gone');

  // A re-wrapped banner no longer matches line for line.
  const rewrapped = load(
    '# Memory\n\n> **TotalReclaw is active.** To store a fact, run `tr remember "<text>"`\n> in a shell.\n\n' + USER,
  );
  assert(rewrapped.result === 'updated', 're-wrapped banner: updated');
  assert(!rewrapped.content.includes('tr remember'), 're-wrapped banner: stale instruction removed');
  assert(rewrapped.content.includes('call the `memory_save` tool'), 're-wrapped banner: names memory_save');
  assert(rewrapped.content.endsWith(USER), 're-wrapped banner: user content kept');
}

{
  const current = MEMORY_HEADER + USER;
  const r = load(current);
  assert(r.result === 'unchanged' && r.content === current, 'current banner: left alone');
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`# ${n - failures}/${n} passed`);
if (failures > 0) process.exit(1);
