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

// ── Only the banner block changes ──────────────────────────────────────────
{
  const stale = STALE_BANNERS[0].join('\n');
  const note = '## Notes\n- the old plugin ran `tr remember "x"` in a shell\n\n' + stale + '\n';
  const { content } = load(`# Memory\n\n${stale}\n\n${note}`);
  assert(content === MEMORY_HEADER + note, 'a note below the banner that quotes the old text stays as it is');
}

// ── Line endings and BOM ───────────────────────────────────────────────────
for (const [i, stale] of STALE_BANNERS.entries()) {
  const mixed = stale.map((l, j) => l + (j % 2 ? '\r\n' : '\n')).join('');
  const { content } = load(`# Memory\n\n${mixed}\n${USER}`);
  assert(
    !content.includes('tr remember') && !content.includes('totalreclaw_remember') && content.includes('memory_save') && content.endsWith(USER),
    `old banner ${i}: mixed LF and CRLF is upgraded`,
  );
}
{
  const bom = '\uFEFF';
  const old = `${bom}# Memory\n\n${STALE_BANNERS[0].join('\n')}\n\n${USER}`;
  assert(load(old).content === bom + MEMORY_HEADER + USER, 'BOM stays first after an upgrade');
  assert(load(bom + USER).content === bom + MEMORY_HEADER + USER, 'BOM stays first when the banner is prepended');
}

// ── Atomic write ───────────────────────────────────────────────────────────
const old = `# Memory\n\n${STALE_BANNERS[0].join('\n')}\n\n${USER}`;
function workspace(): { dir: string; file: string } {
  const dir = path.join(TMP, `ws-${ws++}`);
  fs.mkdirSync(dir);
  return { dir, file: path.join(dir, 'MEMORY.md') };
}
const ensure = (dir: string, upgrade = upgradeMemoryBanner) =>
  ensureMemoryHeaderFile(dir, MEMORY_HEADER, undefined, upgrade);
{
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  fs.chmodSync(file, 0o640);
  const inode = fs.statSync(file).ino;
  ensure(dir);
  assert((fs.statSync(file).mode & 0o777) === 0o640, 'the file mode is kept');
  assert(fs.statSync(file).ino !== inode, 'the file is replaced by rename, not truncated');
  assert(fs.readdirSync(dir).join() === 'MEMORY.md', 'no temp file is left');
}
for (const dangling of [false, true]) {
  const { dir, file } = workspace();
  const target = path.join(TMP, `target-${ws}.md`);
  if (!dangling) fs.writeFileSync(target, old);
  fs.symlinkSync(target, file);
  ensure(dir);
  assert(fs.lstatSync(file).isSymbolicLink(), `symlink${dangling ? ' (dangling)' : ''}: the link stays a link`);
  assert(fs.readFileSync(target, 'utf-8').includes('memory_save'), `symlink${dangling ? ' (dangling)' : ''}: the target gets the banner`);
}
{
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  const edited = old + 'a line the user saved meanwhile\n';
  const result = ensure(dir, (content) => {
    fs.writeFileSync(file, edited);
    return upgradeMemoryBanner(content);
  });
  assert(result === 'unchanged' && fs.readFileSync(file, 'utf-8') === edited, 'changed between read and rename: this turn is skipped');
  assert(fs.readdirSync(dir).join() === 'MEMORY.md', 'skipped turn leaves no temp file');
}
if (process.getuid?.() !== 0) {
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  fs.chmodSync(file, 0o444);
  assert(ensure(dir) === 'error' && fs.readFileSync(file, 'utf-8') === old, 'a read-only file is not replaced');
}

// ── index.ts wiring ────────────────────────────────────────────────────────
const index = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf-8');
const wiring = index.slice(index.indexOf('function ensureMemoryHeader('), index.indexOf('// Dynamic candidate pool sizing'));
assert(/ensureMemoryHeaderFile\([\s\S]*upgradeMemoryBanner/.test(wiring), 'index.ts passes the upgrade function');
assert(wiring.includes('logger.warn(') && wiring.includes('memoryHeaderWarned'), 'index.ts warns once when the banner cannot be written');

// ── Pairing text for the agent ─────────────────────────────────────────────
for (const [name, from, to] of [
  ['setup error message', 'function buildSetupErrorMsg()', 'const SETUP_ERROR_MSG'],
  ['setup-pending banner', '## TotalReclaw setup pending', 'reserved for users running it'],
]) {
  const text = index.slice(index.indexOf(from), index.indexOf(to, index.indexOf(from)));
  assert(text.includes('/plugin/totalreclaw/pair/init'), `${name}: names the in-process route for the agent`);
  assert(!text.includes('--url-pin') && text.includes('openclaw totalreclaw pair'), `${name}: the CLI pair command is for the user's terminal only`);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`# ${n - failures}/${n} passed`);
if (failures > 0) process.exit(1);
