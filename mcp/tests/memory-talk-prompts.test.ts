/**
 * Automatic memory stored notes about memory itself. The MCP server keeps its
 * own copies of the extraction prompts (#1222): they have core's sentence about it.
 */
import fs from 'fs';
import path from 'path';

import { COMPACTION_SYSTEM_PROMPT, EXTRACTION_SYSTEM_PROMPT } from '../src/extraction/extractor.js';

const oneLine = (s: string): string => s.split(/\s+/).join(' ');

describe.each([
  ['extraction', EXTRACTION_SYSTEM_PROMPT],
  ['compaction', COMPACTION_SYSTEM_PROMPT],
])('%s prompt', (name, prompt) => {
  it('leaves out talk about the memory itself, in core\'s words', () => {
    const core = fs.readFileSync(path.join(__dirname, `../../rust/totalreclaw-core/src/prompts/${name}.md`), 'utf8');
    const rule = /Nothing about this memory itself:.*?work on another memory product\)\./.exec(oneLine(core));
    expect(rule).not.toBeNull();
    expect(oneLine(prompt)).toContain(rule![0]);
    expect(oneLine(prompt)).toContain('asked you to forget or not to store gives no memory either, the thing included');
    expect(oneLine(prompt)).toContain('A general rule about a kind of information ("never save my health data") is kept.');
  });
});
