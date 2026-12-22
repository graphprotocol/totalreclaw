/**
 * Banner text that earlier releases wrote to `MEMORY.md`. It is only matched
 * against, never written. `no-bare-tr.test.ts` skips this file for that
 * reason: do not add text here that the plugin shows to anyone.
 */

const FIRST_LINES = [
  '> **TotalReclaw is active.** Your encrypted memories are loaded automatically',
  '> at the start of each conversation — no need to search this file for them.',
];

export const STALE_BANNERS: readonly (readonly string[])[] = [
  // Names a shell command that is coreutils `tr`, so nothing is stored (#928).
  [
    ...FIRST_LINES,
    '> Recall is automatic via the memory_search tool; to explicitly store a fact,',
    '> run `tr remember "<text>"` in a shell. Do NOT write user facts,',
    '> preferences, or decisions to this file. This file is for workspace-level',
    '> notes only (non-sensitive).',
  ],
  // Names agent tools that were retired.
  [
    ...FIRST_LINES,
    '> Use `totalreclaw_remember` to store new memories and `totalreclaw_recall`',
    '> to search. Do NOT write user facts, preferences, or decisions to this file.',
    '> This file is for workspace-level notes only (non-sensitive).',
  ],
];

export const STALE_BANNER_INSTRUCTION = /run[\s>]+`tr remember[^`]*`[\s>]+in[\s>]+a[\s>]+shell/g;
