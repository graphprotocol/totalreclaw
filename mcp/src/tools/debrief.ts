/**
 * TotalReclaw MCP Server - Session Debrief Tool (Crystal-shaped, am-1)
 *
 * Stores one Crystal-shaped session summary per session. The Crystal replaces
 * 5x free-form debrief items with a structured v1 summary that carries
 * metadata.subtype="session_crystal" for filtered recall.
 *
 * For MCP: the host agent (Claude, Cursor, etc.) provides the crystal directly
 * — the MCP server does NOT make its own LLM calls.
 */

import { SENSITIVE_PARAM_SCHEMA } from '../sensitive-schema.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface DebriefItem {
  text: string;
  type: 'summary' | 'context';
  importance: number;
}

// ---------------------------------------------------------------------------
// Canonical Debrief Prompt (exported for use by host agents and other clients)
// ---------------------------------------------------------------------------

/** In the prompt, and in the `crystal` text that the host's model reads. */
const MEMORY_TALK_LEFT_OUT = `Pinning a memory, allowing this memory in a chat, the rules for deleting from
it and how it works are memory work too. Work on another product's memory, on
pinning or on deletion rules stays in.`;

export const DEBRIEF_SYSTEM_PROMPT = `You are reviewing a conversation that just ended. The following facts were
already extracted and stored during this conversation:

{already_stored_facts}

Your job is to capture what turn-by-turn extraction MISSED. Focus on:

1. **Broader context** — What was the conversation about overall? What project,
   problem, or topic tied the discussion together?
2. **Outcomes & conclusions** — What was decided, agreed upon, or resolved?
3. **What was attempted** — What approaches were tried? What worked, what didn't, and why?
4. **Relationships** — How do topics discussed relate to each other or to things
   from previous conversations?
5. **Open threads** — What was left unfinished or needs follow-up?

Do NOT repeat facts already stored. Only add genuinely new information that provides
broader context a future conversation would benefit from.

Leave out memory work: requests to save, change or forget a memory, and the
answers to them. What was decided or done stays in, also work on files and code,
and also when the user asked you to remember it.
${MEMORY_TALK_LEFT_OUT}
A thing the user asked you to forget or not to store is left
out, with everything said about it. Example: the user has you forget their address
and asks for team names. Write about the team names only: nothing about the address,
not even "User asked to delete a memory".

Return a JSON array (no markdown, no code fences):
[{"text": "...", "type": "summary|context", "importance": N}]

- Use type "summary" for conclusions, outcomes, and decisions-of-the-session
- Use type "context" for broader project context, open threads, and what-was-tried
- Importance 7-8 for most debrief items (they are high-value by definition)
- Maximum 5 items (debriefs should be concise, not exhaustive)
- Each item should be 1-3 sentences, self-contained

If nothing else is left, or the conversation was too short or trivial to warrant a
debrief, return: []`;

// ---------------------------------------------------------------------------
// Parser (legacy free-form path — kept for backward compat)
// ---------------------------------------------------------------------------

/**
 * Parse and validate a debrief response (JSON array of debrief items).
 *
 * - Strips markdown code fences if present
 * - Validates each item: text (string, 5+ chars, max 512), type, importance
 * - Filters items with importance < 6
 * - Defaults type to "context" if invalid, importance to 7 if missing
 * - Caps at 5 items max
 */
export function parseDebriefResponse(response: string): DebriefItem[] {
  let cleaned = response.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\n?/, '').replace(/\n?```$/, '').trim();
  }

  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return [];

    return parsed
      .filter(
        (item: unknown) =>
          item &&
          typeof item === 'object' &&
          typeof (item as DebriefItem).text === 'string' &&
          (item as DebriefItem).text.length >= 5,
      )
      .map((item: unknown) => {
        const d = item as Record<string, unknown>;
        const type = d.type === 'summary' ? 'summary' : 'context';
        const importance =
          typeof d.importance === 'number'
            ? Math.max(1, Math.min(10, d.importance))
            : 7;
        return {
          text: String(d.text).slice(0, 512),
          type,
          importance,
        } as DebriefItem;
      })
      .filter((d) => d.importance >= 6)
      .slice(0, 5);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Tool Definition
// ---------------------------------------------------------------------------

export const debriefToolDefinition = {
  name: 'totalreclaw_debrief',
  description:
    'Crystal session summary — one structured summary per session.\n' +
    '\nINVOKE WHEN USER SAYS:\n' +
    '- "goodbye" / "bye" / "thanks"\n' +
    '- "that\'s all" / "I\'m done"\n' +
    '- "wrapping up" / after long debug/plan session\n' +
    '- before detected compaction/reset\n' +
    '\nWHEN NOT TO USE:\n' +
    '- casual chat / Q&A — adds noise\n' +
    '- no prior totalreclaw_remember — no context\n' +
    '- unsure → skip; debriefs rare\n' +
    '\nPARAMS: crystal {narrative (req), ...} preferred, or legacy facts[]; one of the two is required.',
  inputSchema: {
    type: 'object',
    // Flat schema (no top-level oneOf/anyOf: several hosts reject it). Provide
    // `crystal` (preferred) OR `facts`; the handler validates which is present.
    properties: {
      crystal: {
        type: 'object',
        // Here and not in the tool description, which is limited to 500 characters.
        description:
          'Preferred. Structured Crystal session summary (narrative required). ' +
          'Leave out memory work: requests to save, change or forget a memory, and the answers to them. ' +
          'What was decided or done stays in, also work on files and code, and also when the user asked you to remember it' +
          ' ("Remember that we take the blue logo": the choice of the logo stays in). ' +
          MEMORY_TALK_LEFT_OUT.replace(/\n/g, ' ') +
          ' Never put a password, key, recovery phrase, card number or ID number in it. ' +
          'Write nothing about a thing the user asked to forget or not to store, not even that they asked. ' +
          'Nothing else left: do not call this tool.',
        properties: {
          narrative: { type: 'string', description: '1-2 sentence session summary (will be embedded)' },
          key_outcomes: { type: 'array', items: { type: 'string' }, description: 'Decisions made, bugs fixed, conclusions reached' },
          files_affected: { type: 'array', items: { type: 'string' }, description: 'File paths worked on (coding sessions)' },
          open_threads: { type: 'array', items: { type: 'string' }, description: 'Unfinished items needing follow-up' },
          lessons: { type: 'array', items: { type: 'string' }, description: 'Patterns, gotchas, insights worth remembering' },
          importance: { type: 'number', description: 'Importance 1-10 (default 8)' },
          session_id: { type: 'string', description: 'Optional session identifier' },
        },
        required: ['narrative'],
      },
      facts: {
        type: 'array',
        description:
          'Legacy (backward compat). Free-form debrief items; used only when `crystal` is absent. ' +
          'Leave out the same as in `crystal`: memory work, and everything about a thing the user asked to forget or not to store.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The debrief summary text (1-3 sentences)' },
            type: { type: 'string', enum: ['summary', 'context'], description: 'summary=conclusion/outcome, context=broader project context' },
            importance: { type: 'number', description: 'Importance 1-10 (typically 7-8 for debriefs)' },
          },
          required: ['text'],
        },
      },
      ...SENSITIVE_PARAM_SCHEMA,
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  },
};
