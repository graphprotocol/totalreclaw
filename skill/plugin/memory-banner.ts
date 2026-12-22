/**
 * The TotalReclaw banner at the top of the workspace `MEMORY.md`, and the
 * upgrade of banners that earlier releases wrote (#928). Pure string code.
 */

import { STALE_BANNER_INSTRUCTION, STALE_BANNERS } from './memory-banner-legacy.js';

export const MEMORY_HEADER = `# Memory

> **TotalReclaw is active.** Your encrypted memories are loaded automatically
> at the start of each conversation — no need to search this file for them.
> Recall is automatic via the memory_search tool; to explicitly store a fact,
> call the \`memory_save\` tool. Never use a shell command for this. Do NOT
> write user facts, preferences, or decisions to this file. This file is for
> workspace-level notes only (non-sensitive).

`;

/** The banner lines alone, without the `# Memory` title. */
const BANNER = MEMORY_HEADER.slice(MEMORY_HEADER.indexOf('>')).trimEnd();

/**
 * Replace a stale banner in `content`. Text outside the banner is not touched.
 * Returns `content` unchanged when there is nothing stale in it.
 */
export function upgradeMemoryBanner(content: string): string {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  let out = content;
  for (const stale of STALE_BANNERS) {
    out = out.split(stale.join(eol)).join(BANNER.split('\n').join(eol));
  }
  // A banner that was edited or re-wrapped no longer matches line for line.
  // Replace only the stale instruction in it.
  return out.replace(STALE_BANNER_INSTRUCTION, 'call the `memory_save` tool');
}
