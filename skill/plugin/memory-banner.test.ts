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

{
  const note = '> note: the old plugin said to run `tr remember "x"` in a shell\n';
  const beside = MEMORY_HEADER.trimEnd() + '\n' + note + USER;
  const r = load(beside);
  assert(r.result === 'unchanged' && r.content === beside, 'current banner: a quoted note beside it stays as it is');
  const after = load(`# Memory\n\n${STALE_BANNERS[0].join('\n')}\n>\n${note}`);
  assert(after.content.endsWith(`>\n${note}`) && after.content.includes('memory_save'), 'a note after an empty ">" line stays as it is');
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

// ── Written in place ───────────────────────────────────────────────────────
const old = `# Memory\n\n${STALE_BANNERS[0].join('\n')}\n\n${USER}`;
function workspace(): { dir: string; file: string } {
  const dir = path.join(TMP, `ws-${ws++}`);
  fs.mkdirSync(dir);
  return { dir, file: path.join(dir, 'MEMORY.md') };
}
const ensure = (dir: string, upgrade = upgradeMemoryBanner) =>
  ensureMemoryHeaderFile(dir, MEMORY_HEADER, undefined, upgrade);
const root = process.getuid?.() === 0;
{
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  fs.chmodSync(file, 0o640);
  if (root) fs.chownSync(file, 1000, 1000);
  const before = fs.statSync(file);
  ensure(dir);
  const after = fs.statSync(file);
  assert((after.mode & 0o777) === 0o640, 'the file mode is kept');
  assert(after.uid === before.uid && after.gid === before.gid && after.ino === before.ino, 'the same file, with the same owner');
  assert(fs.readdirSync(dir).join() === 'MEMORY.md', 'no other file is written');
}
{
  // The workspace is itself a link, and MEMORY.md is a relative link in it.
  const base = path.join(TMP, `ws-${ws++}`);
  fs.mkdirSync(path.join(base, 'data', 'ws'), { recursive: true });
  fs.mkdirSync(path.join(base, 'data', 'shared'));
  const target = path.join(base, 'data', 'shared', 'MEMORY.md');
  fs.writeFileSync(target, old);
  fs.symlinkSync('../shared/MEMORY.md', path.join(base, 'data', 'ws', 'MEMORY.md'));
  fs.symlinkSync(path.join(base, 'data', 'ws'), path.join(base, 'workspace'));
  const result = ensure(path.join(base, 'workspace'));
  assert(result === 'unchanged' && fs.readFileSync(target, 'utf-8') === old, 'a link out of the workspace: the file is not changed');
  assert(!fs.existsSync(path.join(base, 'shared')), 'a link out of the workspace: nothing is created elsewhere');
  assert(fs.lstatSync(path.join(base, 'data', 'ws', 'MEMORY.md')).isSymbolicLink(), 'the link stays a link');
}
{
  const { dir, file } = workspace();
  const target = path.join(TMP, `target-${ws}.md`);
  fs.symlinkSync(target, file);
  assert(ensure(dir) === 'unchanged' && !fs.existsSync(target), 'a dangling link: nothing is created');
}
{
  // Inside the workspace a link is followed, also when the workspace is a link.
  const base = path.join(TMP, `ws-${ws++}`);
  fs.mkdirSync(path.join(base, 'data', 'notes'), { recursive: true });
  const target = path.join(base, 'data', 'notes', 'MEMORY.md');
  fs.writeFileSync(target, old);
  fs.symlinkSync('notes/MEMORY.md', path.join(base, 'data', 'MEMORY.md'));
  fs.symlinkSync(path.join(base, 'data'), path.join(base, 'workspace'));
  assert(ensure(path.join(base, 'workspace')) === 'updated' && fs.readFileSync(target, 'utf-8').includes('memory_save'), 'a link inside a linked workspace: the real file is upgraded');
  assert(fs.lstatSync(path.join(base, 'data', 'MEMORY.md')).isSymbolicLink(), 'the link stays a link');
}
{
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  const edited = old + 'a line the user saved meanwhile\n';
  const result = ensure(dir, (content) => {
    fs.writeFileSync(file, edited);
    return upgradeMemoryBanner(content);
  });
  assert(result === 'unchanged' && fs.readFileSync(file, 'utf-8') === edited, 'changed since the read: this turn is skipped');
}
if (!root) {
  const { dir, file } = workspace();
  fs.writeFileSync(file, old);
  fs.chmodSync(dir, 0o555);
  const result = ensure(dir);
  fs.chmodSync(dir, 0o755);
  assert(result === 'updated' && fs.readFileSync(file, 'utf-8').includes('memory_save'), 'a folder that is not writable: the file is still updated');
  fs.chmodSync(file, 0o444);
  fs.writeFileSync(path.join(dir, 'other'), '');
  const ro = workspace();
  fs.writeFileSync(ro.file, old);
  fs.chmodSync(ro.file, 0o444);
  assert(ensure(ro.dir) === 'error' && fs.readFileSync(ro.file, 'utf-8') === old, 'a read-only file is not replaced');
}

// ── index.ts wiring ────────────────────────────────────────────────────────
const index = fs.readFileSync(new URL('./index.ts', import.meta.url), 'utf-8');
const wiring = index.slice(index.indexOf('function ensureMemoryHeader('), index.indexOf('// Dynamic candidate pool sizing'));
assert(/ensureMemoryHeaderFile\([\s\S]*upgradeMemoryBanner/.test(wiring), 'index.ts passes the upgrade function');
assert(wiring.includes('logger.warn(') && wiring.includes('memoryHeaderWarned'), 'index.ts warns once when the banner cannot be written');

// ── Pairing text for the agent ─────────────────────────────────────────────
// ── The phrase rule in every setup and pairing text ────────────────────────
// Each sentence that speaks of the phrase either forbids it in chat or places
// it in the user's browser or terminal. A text that asks for it in chat, or
// lets the agent make one, fails here.
const gate = fs.readFileSync(new URL('./memory/tool-gating.ts', import.meta.url), 'utf-8');
const slice = (source: string, from: string, to: string): string => {
  const a = source.indexOf(from);
  const b = source.indexOf(to, a + from.length);
  assert(a !== -1 && b !== -1, `found the text from "${from}"`);
  return source.slice(a, b);
};
for (const [name, from, to] of [
  ['setup error message', 'function buildSetupErrorMsg()', 'const SETUP_ERROR_MSG'],
  ['setup-pending banner', '## TotalReclaw setup pending', '// One-time welcome message'],
]) {
  const text = slice(index, from, to);
  assert(text.includes('/plugin/totalreclaw/pair/init'), `${name}: names the in-process route for the agent`);
  assert(!text.includes('--url-pin') && text.includes('openclaw totalreclaw pair'), `${name}: the CLI pair command is for the user's terminal only`);
}

/** The string literals of a piece of source, joined. Comments are dropped. */
const literals = (code: string): string =>
  [...code.replace(/^\s*\/\/.*$/gm, '').matchAll(/'((?:[^'\\\n]|\\.)*)'/g)].map((m) => m[1].replace(/\\n/g, '\n')).join('');
const TEXTS: Array<[string, string]> = [
  ['setup error message', literals(slice(index, 'function buildSetupErrorMsg()', 'const SETUP_ERROR_MSG'))],
  ['setup-pending banner', literals(slice(index, "'## TotalReclaw setup pending", '// One-time welcome message'))],
  ['tool gate message', literals(slice(gate, "'TotalReclaw setup pending", '};'))],
  ['slash command: setup and pair', literals(slice(index, "if (sub === 'onboard' || sub === 'setup'", "if (sub === 'status')"))],
];
for (const [name, text] of TEXTS) {
  const sentences = text.split(/(?<=[.?!])\s+|\n\n/).filter((t) => /phrase|mnemonic|seed words/i.test(t));
  const bad = sentences.filter((t) => !/never|do not|don't|browser|terminal|why not|no phrase/i.test(t));
  assert(sentences.length > 0 && bad.length === 0, `${name}: no sentence asks for the phrase in chat or lets the agent make one${bad.length ? `: ${bad[0]}` : ''}`);
  if (!name.startsWith('slash')) {
    assert(sentences.some((t) => /do not\b.*\b(generate|relay)/i.test(t)), `${name}: forbids the agent to generate or relay a phrase`);
  }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`# ${n - failures}/${n} passed`);
if (failures > 0) process.exit(1);
