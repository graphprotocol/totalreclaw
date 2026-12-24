// GENERATED from skill/plugin/chat-groups/owner-list.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * The words of the owner's command about groups: list, allow, block, remove,
 * jobs. The OpenClaw plugin and the MCP server answer them the same way (#1056);
 * each checks for itself who is asking. The plugin holds the source and
 * skill/scripts/sync-forget.mjs copies it into the MCP server.
 */
import { groupId, normalizeId } from './decide.js';
import { GROUPS_FILE, cleanName, listSeen, readAllowed, removeSeen, seenGroups, setAllowed, setJobs } from './files.js';
import type { SeenGroup } from './files.js';

export const HEAD = 'Memory works in direct chats. Groups need to be allowed by the owner.';

/** The chat part of an id, without anything a chat app would act on. */
const shownId = (id: string): string => id.replace(/[\p{C}\s]/gu, '');

/** One group on one line. The name is last: a group admin chooses it. */
function line(gid: string, state: string, seen?: SeenGroup): string {
  const [platform, ...chat] = shownId(gid).split(':');
  const name = seen && typeof seen.name === 'string' ? cleanName(seen.name) : '';
  const since = typeof seen?.first === 'string' ? ` (first seen ${cleanName(seen.first)})` : '';
  return `${platform} ${chat.join(':')}${since}: ${state}${name ? ` Name: ${name}` : ''}`;
}

function list(dir: string): string {
  const { allowed, jobs, broken } = readAllowed(dir);
  const seen = listSeen(dir);
  const known = new Set(seen.map((e) => normalizeId(e.id)));
  const lines = seen.map((e) => `${e.n}. ${line(e.id, allowed.has(normalizeId(e.id)) ? 'on.' : 'off.', e)}`);
  for (const gid of [...allowed].sort()) if (!known.has(gid)) lines.push(line(gid, 'on.'));
  const out = [HEAD];
  if (broken) out.push(`${GROUPS_FILE} cannot be read, so no group is allowed.`);
  if (!lines.length) out.push('I have not seen a group yet. Write to me in the group once, then try again.');
  out.push(...lines, `Scheduled jobs and heartbeats: ${jobs ? 'on' : 'off'}.`);
  out.push('To change: allow <number>, block <number>, remove <number>, allow jobs, block jobs.');
  return out.join('\n');
}

/** `args` is what follows the command. The caller has checked who is asking. */
export function groupWords(dir: string, args: string): string {
  const [action = 'list', ...rest] = args.trim().split(/\s+/).filter(Boolean);
  const verb = action.toLowerCase();
  const target = rest.join(' ').trim().toLowerCase().replace(/\.$/, '');
  try {
    if (verb === 'list' && !target) return list(dir);
    if (!['allow', 'block', 'remove'].includes(verb) || !target) {
      return 'I know: list, allow <number>, block <number>, remove <number>, allow jobs, block jobs.';
    }
    if (target === 'jobs' && verb !== 'remove') {
      setJobs(dir, verb === 'allow');
      return verb === 'allow'
        ? 'Scheduled jobs and heartbeats: on. This also covers jobs that somebody made in a group.'
        : 'Scheduled jobs and heartbeats: off.';
    }
    // A full id works without the list, also for a group that is not on it: a
    // block must not fail because the list cannot be read. The list gives the name.
    const at = target.indexOf(':');
    const byId = at > 0 ? groupId(target.slice(0, at), target.slice(at + 1)) : undefined;
    const entry = byId
      ? seenGroups(dir).find((e) => normalizeId(e.id) === byId)
      : listSeen(dir).find((e) => String(e.n) === target);
    const gid = byId ?? (entry ? normalizeId(entry.id) : undefined);
    if (!gid) return `There is no group with this number.\n${list(dir)}`;
    setAllowed(dir, gid, verb === 'allow');
    if (verb === 'remove') {
      try {
        removeSeen(dir, gid);
      } catch {
        return line(gid, 'off, but it could not be taken off the list.', entry);
      }
      return line(gid, 'off and removed from the list.', entry);
    }
    return verb === 'allow'
      ? line(gid, 'on. Everybody in this group who can talk to me can now read, change and add to your memory.', entry)
      : line(gid, 'off. I no longer use memory there. What is already stored stays.', entry);
  } catch {
    return 'Nothing was changed: the group files in ~/.totalreclaw cannot be read or written.';
  }
}
