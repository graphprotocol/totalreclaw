// GENERATED from mcp/src/forget/own-notes.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * What a forget answer says about the agent's own notes (#934). A forget changes
 * the vault only; an agent may have copied the fact into a file that loads in
 * every session. Pinned by `tests/parity/fixtures/forget-own-notes-v1.json`.
 */

export const REMOVED_ONLY_NOTE = 'A forget changes TotalReclaw only.';

export const OWN_NOTES_NOTE =
  'If your own notes or memory files (for example USER.md or MEMORY.md) hold ' +
  'what the user asked to forget, remove only that there, and tell the user what you did or could not do, without repeating it.';

/** An inactive id can be an old version: the content is then stored under a new one. */
export const REPLACED_NOTE =
  'If it was replaced, search again, and forget the new memory only if it still says what the user asked to forget.';
