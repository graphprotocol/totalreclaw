/**
 * internal#866: forget only when the user asks. The agent-facing guidance
 * must say, forcefully (MUST / NEVER; soft wording failed with Codex, see #717
 * and #758): call totalreclaw_forget only when the user asks to forget, delete
 * or remove a memory; on a correction NEVER forget the old memory, use
 * totalreclaw_remember with replaces=<old id> (or auto-extraction); if unsure,
 * ask. The pinned-fact confirmation text is unchanged.
 */

import { FORGET_TOOL_DESCRIPTION, SERVER_GUIDE, SERVER_INSTRUCTIONS } from '../src/prompts';
import { forgetToolDefinition } from '../src/tools/forget';
import { pinConfirmation } from '../src/pin-confirm';

describe('forget guidance', () => {
  test('server instructions state the rule forcefully, inside the first 2,000 characters', () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(2000);
    expect(SERVER_INSTRUCTIONS).toMatch(/MUST call totalreclaw_forget ONLY when the user asks to forget, delete or remove a memory/);
    expect(SERVER_INSTRUCTIONS).toMatch(/NEVER forget the old memory on a correction[^\n]*totalreclaw_remember with replaces=<old fact id>/);
    expect(SERVER_INSTRUCTIONS).toMatch(/Unsure\? Ask/);
  });

  test('the tool description carries the same rule and stays within the 500-character budget', () => {
    expect(forgetToolDefinition.description).toBe(FORGET_TOOL_DESCRIPTION);
    expect(FORGET_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(500);
    expect(FORGET_TOOL_DESCRIPTION).toMatch(/MUST call ONLY when user asks to forget\/delete\/remove/);
    expect(FORGET_TOOL_DESCRIPTION).toMatch(/NEVER forget the old one: totalreclaw_remember replaces=<old id>/);
    expect(FORGET_TOOL_DESCRIPTION).toMatch(/unsure → ask/);
    expect(FORGET_TOOL_DESCRIPTION).toMatch(/pinned → ask first/);
    expect(FORGET_TOOL_DESCRIPTION).toContain(
      'Forget only what the user named. For another memory that says something like it (a rule, a restatement), do not forget it in the same turn',
    );
  });

  test('the full guide says it too, and no longer calls for a plain store on a correction', () => {
    expect(SERVER_GUIDE).toMatch(/MUST call totalreclaw_forget ONLY when the user asks to forget, delete or remove a memory/);
    expect(SERVER_GUIDE).toMatch(/NEVER forget the old one: call totalreclaw_remember with replaces=<old fact id>/);
    expect(SERVER_GUIDE).toMatch(/or leave it to auto-extraction/);
    expect(SERVER_GUIDE).toMatch(/If you are unsure whether the user wants a memory removed, ask first/);
    expect(SERVER_GUIDE).not.toMatch(/forget the old (one|memory) (and|then)/i);
  });

  test('the pinned-fact confirmation text is unchanged', () => {
    expect(SERVER_GUIDE).toContain('Never unpin, overwrite or forget a pinned memory on your own to make a new fact fit.');
    expect(SERVER_GUIDE).toContain('Never forget a pinned memory unless the user asked to forget that specific memory.');
    const ask = pinConfirmation('forget', 'fact-1', {});
    expect(ask?.message).toBe('Nothing was removed yet. This memory is pinned. Forget it anyway?');
  });
});
