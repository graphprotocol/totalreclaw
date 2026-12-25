/**
 * Automatic memory stored notes about memory itself. The plugin keeps its own
 * copies of the extraction prompts (#1222): they have core's sentence about it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { COMPACTION_SYSTEM_PROMPT, EXTRACTION_SYSTEM_PROMPT } from './extractor.js';

const oneLine = (s: string): string => s.split(/\s+/).join(' ');
for (const [name, prompt] of [['extraction', EXTRACTION_SYSTEM_PROMPT], ['compaction', COMPACTION_SYSTEM_PROMPT]] as const) {
  const core = readFileSync(new URL(`../../../rust/totalreclaw-core/src/prompts/${name}.md`, import.meta.url), 'utf8');
  const rule = /Nothing about this memory itself:.*?work on another memory product\)\./.exec(oneLine(core));
  assert.ok(rule, `core ${name} prompt`);
  assert.ok(oneLine(prompt).includes(rule[0]), `${name}: the same sentence as core`);
  assert.match(oneLine(prompt), /asked you to forget or not to store gives no memory either, the thing included/);
  assert.match(oneLine(prompt), /A general rule about a kind of information \("never save my health data"\) is kept\./);
}

console.log('ALL TESTS PASSED');
