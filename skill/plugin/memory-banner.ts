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

/** A line without its line ending. */
const bare = (line: string): string => line.replace(/\r?\n$/, '');

/**
 * Replace a stale banner in `content`. Only the banner block changes: the
 * first blockquote that says "TotalReclaw is active". Line endings are matched
 * line by line, and a leading BOM stays. Returns `content` unchanged when the
 * block holds nothing stale.
 */
export function upgradeMemoryBanner(content: string): string {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = content.slice(bom.length).split(/(?<=\n)/);
  // An empty ">" line ends the block: what follows it may be the user's own note.
  const quoted = (i: number): boolean =>
    i >= 0 && i < lines.length && lines[i].startsWith('>') && bare(lines[i]).trim() !== '>';

  let start = lines.findIndex((l) => l.startsWith('>') && l.includes('TotalReclaw is active'));
  if (start === -1) return content;
  let end = start + 1;
  while (quoted(start - 1)) start--;
  while (quoted(end)) end++;

  const block = lines.slice(start, end);
  if (block.join('').replace(/\r\n/g, '\n').includes(BANNER)) return content;
  for (const stale of STALE_BANNERS) {
    const at = block.findIndex((_, i) => stale.every((line, j) => block[i + j] !== undefined && bare(block[i + j]) === line));
    if (at === -1) continue;
    const eol = block[at].slice(bare(block[at]).length) || '\n';
    const last = block[at + stale.length - 1];
    block.splice(at, stale.length, BANNER.split('\n').join(eol) + last.slice(bare(last).length));
  }
  // A banner that was edited or re-wrapped no longer matches line for line.
  // Replace only the stale instruction in it.
  const banner = block.join('').replace(STALE_BANNER_INSTRUCTION, 'call the `memory_save` tool');

  return bom + lines.slice(0, start).join('') + banner + lines.slice(end).join('');
}
