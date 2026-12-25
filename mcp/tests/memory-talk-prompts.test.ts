/**
 * Automatic memory stored notes about memory itself. The MCP server keeps its
 * own copies of the extraction prompts (#1222): they have core's sentence about it.
 */
import fs from 'fs';
import path from 'path';

import {
  COMPACTION_SYSTEM_PROMPT,
  DEBRIEF_SYSTEM_PROMPT as EXTRACTOR_DEBRIEF_PROMPT,
  EXTRACTION_SYSTEM_PROMPT,
} from '../src/extraction/extractor.js';
import { DEBRIEF_SYSTEM_PROMPT as TOOL_DEBRIEF_PROMPT, debriefToolDefinition } from '../src/tools/debrief.js';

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

const PIN_SENTENCE =
  'Pinning a memory, allowing this memory in a chat, the rules for deleting from it and how it works are ' +
  'memory work too. Work on another product\'s memory, on pinning or on deletion rules stays in.';

describe('the secrets rule of the extraction copies', () => {
  it.each([
    ['extraction', EXTRACTION_SYSTEM_PROMPT],
    ['compaction', COMPACTION_SYSTEM_PROMPT],
  ])('%s is core\'s', (name, prompt) => {
    const core = fs.readFileSync(path.join(__dirname, `../../rust/totalreclaw-core/src/prompts/${name}.md`), 'utf8');
    const rule = /NEVER extract secrets.*?are NOT secrets\./.exec(oneLine(core));
    expect(rule).not.toBeNull();
    expect(oneLine(prompt)).toContain(rule![0]);
  });
});

describe('what a session summary is asked to leave out', () => {
  const crystal = debriefToolDefinition.inputSchema.properties.crystal.description;

  it.each([
    ['the tool\'s prompt', TOOL_DEBRIEF_PROMPT],
    ['the extractor\'s prompt', EXTRACTOR_DEBRIEF_PROMPT],
    ['the crystal parameter, which the host\'s model reads', crystal],
  ])('%s has the sentence about pinning and deleting', (_name, text) => {
    expect(oneLine(text)).toContain(PIN_SENTENCE);
  });

  it('the crystal parameter asks for no secrets', () => {
    expect(crystal).toContain('Never put a password, key, recovery phrase, card number or ID number in it.');
  });
});
