/**
 * `groups`: the owner's command for an MCP host without the OpenClaw plugin
 * (#1056). Not a tool, so the agent cannot allow a group with a tool call.
 * Every change runs in the user's own terminal only (see `own-terminal.ts`);
 * the list is shown anywhere.
 */

import { groupWords } from '../chat-groups/owner-list.js';
import { notOwnTerminal, type Terminal } from './own-terminal.js';

export interface GroupsIo extends Terminal {
  /** The TotalReclaw folder. */
  dir: string;
  /** What follows `groups` on the command line. */
  args: string[];
  print: (line: string) => void;
  fail: (line: string) => void;
}

/** Returns the exit code. A refusal changes nothing. */
export function runGroups(io: GroupsIo): number {
  const words = io.args.join(' ').trim();
  if (words !== '' && words.toLowerCase() !== 'list') {
    const refusal = notOwnTerminal(io);
    if (refusal) {
      io.fail(`Groups can be changed only in your own terminal: ${refusal.cause}, so nothing was changed. ${refusal.wayOut}`);
      return 1;
    }
  }
  io.print(groupWords(io.dir, words));
  return 0;
}
