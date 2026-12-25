/**
 * @jest-environment node
 */

describe('Prompts validation', () => {
  const { PROMPT_DEFINITIONS, getPromptMessages, SERVER_INSTRUCTIONS } = require('../dist/prompts.js');

  it('PROMPT_DEFINITIONS has at least 2 prompts', () => {
    expect(PROMPT_DEFINITIONS.length).toBeGreaterThanOrEqual(2);
  });

  it('each prompt has name and description', () => {
    for (const p of PROMPT_DEFINITIONS) {
      expect(typeof p.name).toBe('string');
      expect(p.name.length).toBeGreaterThan(0);
      expect(typeof p.description).toBe('string');
      expect(p.description.length).toBeGreaterThan(0);
    }
  });

  it('getPromptMessages returns messages for totalreclaw_start', () => {
    const msgs = getPromptMessages('totalreclaw_start', { topic: 'cooking' });
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content.text).toContain('cooking');
  });

  it('getPromptMessages returns messages for totalreclaw_save', () => {
    const msgs = getPromptMessages('totalreclaw_save');
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs[0].role).toBe('user');
    expect(msgs[0].content.text).toContain('extract');
  });

  it('getPromptMessages returns messages for totalreclaw_instructions', () => {
    const msgs = getPromptMessages('totalreclaw_instructions');
    expect(msgs.length).toBeGreaterThan(0);
    expect(msgs[0].content.text).toContain('TotalReclaw');
  });

  it('getPromptMessages throws for unknown prompt', () => {
    expect(() => getPromptMessages('unknown_prompt')).toThrow('Unknown prompt');
  });

  it('totalreclaw_start defaults topic to "recent context" when no args', () => {
    const msgs = getPromptMessages('totalreclaw_start');
    expect(msgs[0].content.text).toContain('recent context');
  });

  it('SERVER_INSTRUCTIONS is a non-empty string', () => {
    expect(typeof SERVER_INSTRUCTIONS).toBe('string');
    expect(SERVER_INSTRUCTIONS.length).toBeGreaterThan(100);
  });
});
