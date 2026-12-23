/**
 * The places that must use the forgotten list (#934). Each line here failed no
 * test when it was taken out, so their presence is asserted in the source.
 * Run with: npx tsx memory/forget-wiring.test.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const index = read('../index.ts');
const cli = read('../cli/tr-cli.ts');
const deps = read('./forget-deps.ts');

const wiring: Array<[string, string, RegExp]> = [
  ['extraction screens its facts', index, /facts = guard\.screen\(facts\);/],
  ['extraction checks each fact', index, /if \(guard\.blocks\(factForBlob,/],
  ['extraction notes what it queued', index, /guard\.queued\(factId,/],
  ['the batch is sent guarded', index, /await sendGuarded\(\{\s*guard,/],
  ['memory_save asks', index, /guardedStore\(saveTool, forgottenList,/],
  ['memory_forget uses the saved list', index, /list: forgottenList\(\) \?\? undefined,/],
  ['the digest is not used after a forget', index, /forgottenAt: forgottenList\(\)\?\.changedAt,/],
  ['the digest is compiled without forgotten rows', index, /forgotten: forgottenRow\(forgottenList\(\)\),/],
  ['the hot cache is dropped', index, /pluginHotCache\?\.clearIfOlderThan\(forgottenList\(\)\?\.changedAt \?\? 0\)/],
  ['automatic recall leaves forgotten rows out', index, /if \(recallForgot\?\.\(docJson\)\) continue;/],
  ['tr remember refuses', cli, /ctx\.forgotten\.size > 0 && checkWrite\(guardCore\(\), text, null, ctx\.forgotten\.entries\(\)\)\) \{\s*die\(/],
  ['tr forget uses the saved list', cli, /list: ctx\.forgotten,/],
  ['an unsaved list is not complete', deps, /listSaved: \(\) => !a\.list \|\| \(a\.list\.flush\(\) && !a\.list\.unreadable\),/],
];

let failed = 0;
for (const [name, source, pattern] of wiring) {
  try {
    assert.match(source, pattern);
    console.log(`ok - ${name}`);
  } catch {
    failed++;
    console.log(`not ok - ${name}: ${pattern}`);
  }
}
process.exit(failed ? 1 : 0);
