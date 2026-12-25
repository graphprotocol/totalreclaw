import * as fs from 'fs';
import * as path from 'path';

import { SERVER_GUIDE } from '../src/prompts.js';
import { debriefToolDefinition, parseDebriefResponse, DEBRIEF_SYSTEM_PROMPT } from '../src/tools/debrief.js';

describe('parseDebriefResponse', () => {
  test('valid JSON array', () => {
    const input = JSON.stringify([
      { text: 'Session was about refactoring the auth module', type: 'summary', importance: 8 },
      { text: 'Migration to new API is still pending', type: 'context', importance: 7 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(2);
    expect(result[0].type).toBe('summary');
    expect(result[0].importance).toBe(8);
    expect(result[1].type).toBe('context');
  });

  test('empty array', () => {
    expect(parseDebriefResponse('[]')).toEqual([]);
  });

  test('strips markdown code fences', () => {
    const input = '```json\n[{"text": "Session summary here with enough text", "type": "summary", "importance": 8}]\n```';
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('summary');
  });

  test('strips bare code fences', () => {
    const input = '```\n[{"text": "Session summary here with enough text", "type": "context", "importance": 7}]\n```';
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
  });

  test('caps at 5 items', () => {
    const items = Array.from({ length: 8 }, (_, i) => ({
      text: `Debrief item number ${i + 1} with enough text`,
      type: 'summary',
      importance: 7,
    }));
    const result = parseDebriefResponse(JSON.stringify(items));
    expect(result).toHaveLength(5);
  });

  test('filters importance below 6', () => {
    const input = JSON.stringify([
      { text: 'Important finding from the session', type: 'summary', importance: 8 },
      { text: 'Trivial detail that should be filtered out', type: 'context', importance: 3 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
    expect(result[0].importance).toBe(8);
  });

  test('importance exactly 6 passes', () => {
    const input = JSON.stringify([
      { text: 'Borderline importance item at exactly six', type: 'summary', importance: 6 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
  });

  test('importance exactly 5 filtered', () => {
    const input = JSON.stringify([
      { text: 'Below threshold importance item at five', type: 'summary', importance: 5 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(0);
  });

  test('validates type — defaults invalid to context', () => {
    const input = JSON.stringify([
      { text: 'Valid summary item for the session', type: 'summary', importance: 7 },
      { text: 'This has an invalid type value set', type: 'fact', importance: 7 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(2);
    expect(result[0].type).toBe('summary');
    expect(result[1].type).toBe('context');
  });

  test('handles invalid JSON gracefully', () => {
    expect(parseDebriefResponse('not json')).toEqual([]);
  });

  test('handles non-array JSON', () => {
    expect(parseDebriefResponse('{"text": "not an array"}')).toEqual([]);
  });

  test('handles empty string', () => {
    expect(parseDebriefResponse('')).toEqual([]);
  });

  test('filters short text (< 5 chars)', () => {
    const input = JSON.stringify([
      { text: 'ok', type: 'summary', importance: 8 },
      { text: 'This is a valid debrief item text', type: 'summary', importance: 8 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
  });

  test('defaults importance to 7 if missing', () => {
    const input = JSON.stringify([
      { text: 'A debrief item without importance score', type: 'summary' },
    ]);
    const result = parseDebriefResponse(input);
    expect(result).toHaveLength(1);
    expect(result[0].importance).toBe(7);
  });

  test('clamps importance to 1-10 range', () => {
    const input = JSON.stringify([
      { text: 'Huge importance value far above maximum', type: 'summary', importance: 99 },
    ]);
    const result = parseDebriefResponse(input);
    expect(result[0].importance).toBe(10);
  });

  test('truncates text to 512 characters', () => {
    const longText = 'x'.repeat(600);
    const input = JSON.stringify([{ text: longText, type: 'summary', importance: 8 }]);
    const result = parseDebriefResponse(input);
    expect(result[0].text).toHaveLength(512);
  });
});

describe('DEBRIEF_SYSTEM_PROMPT', () => {
  test('contains all required sections', () => {
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Broader context');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Outcomes & conclusions');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('What was attempted');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Relationships');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Open threads');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Maximum 5 items');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('{already_stored_facts}');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('summary|context');
  });

  test('asks for nothing about memory work or a forgotten thing', () => {
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('Leave out memory work');
    expect(DEBRIEF_SYSTEM_PROMPT).toContain('not even "User asked to delete a memory"');
    expect(DEBRIEF_SYSTEM_PROMPT).toMatch(/If nothing else is left[^]*return: \[\]$/);
  });

  test.each(['../src/extraction/extractor.ts', '../../skill/plugin/extraction/extractor.ts'])(
    'is the same in %s',
    (file) => {
      expect(fs.readFileSync(path.join(__dirname, file), 'utf8')).toContain(`\`${DEBRIEF_SYSTEM_PROMPT}\``);
    },
  );

  // The host's model writes the summary: it sees the tool and the guide, not the prompt.
  test('every copy names memory work with the same sentence', () => {
    const rule =
      'Leave out memory work: requests to save, change or forget a memory, and the answers to them. ' +
      'What was decided or done stays in, also work on files and code, and also when the user asked you to remember it';
    const plugin = fs.readFileSync(path.join(__dirname, '../../skill/plugin/extraction/extractor.ts'), 'utf8');
    const times = (text: string) => text.replace(/\s+/g, ' ').split(rule).length - 1;
    expect(times(DEBRIEF_SYSTEM_PROMPT)).toBe(1);
    expect(times(debriefToolDefinition.inputSchema.properties.crystal.description)).toBe(1);
    expect(times(SERVER_GUIDE)).toBe(1);
    expect(times(plugin)).toBe(3);
  });

  test('the tool and the guide leave out what the user asked to forget', () => {
    const { crystal, facts } = debriefToolDefinition.inputSchema.properties;
    for (const text of [crystal.description, SERVER_GUIDE]) {
      expect(text).toMatch(/Write nothing about a thing the user asked to forget or not to store, not even that they asked/);
    }
    expect(facts.description).toMatch(/Leave out the same as in `crystal`.*asked to forget or not to store/);
  });
});
