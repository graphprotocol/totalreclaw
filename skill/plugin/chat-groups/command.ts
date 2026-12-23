/**
 * The owner's command `/totalreclaw-groups` (and `openclaw totalreclaw groups`),
 * and the one-time notice. Not a tool: the agent cannot call it, so text in a
 * page or a memory cannot allow a group.
 */
import { memoryAllowed, groupId, kindOfAddress, normalizeId, parseSessionKey } from './decide.js';
import type { SessionEntry } from './decide.js';
import {
  GROUPS_FILE,
  cleanName,
  listSeen,
  noticeGiven,
  readAllowed,
  removeSeen,
  seenGroups,
  setAllowed,
  setJobs,
} from './files.js';
import type { SeenGroup } from './files.js';

export const COMMAND = 'totalreclaw-groups';
const HEAD = 'Memory works in direct chats. Groups need to be allowed by the owner.';
const TERMINAL = 'openclaw totalreclaw groups';
const NOT_HERE = `Please use this command in our direct chat, or run \`${TERMINAL}\` in the terminal.`;
const NOT_OWNER = 'Only the owner can use this command.';
const NO_OWNER = `No owner is set for chat commands (commands.ownerAllowFrom). Run \`${TERMINAL}\` in the terminal.`;
const NOTICE_START = 'New: I no longer use memory in group chats.';

/** Surfaces of the machine or account itself. */
const LOCAL = new Set(['webchat', 'cli', 'tui', 'desktop', 'local']);

/** What the host tells a command handler. */
export interface CommandContext {
  channel?: string;
  from?: string;
  to?: string;
  sessionKey?: string;
  senderIsOwner?: boolean;
  gatewayClientScopes?: string[];
  config?: { commands?: { ownerAllowFrom?: unknown } };
}

/**
 * Undefined when the sender may run the command here; else the line to answer
 * with. Only the owner, on their own surface or in a direct chat.
 */
export async function refusal(
  ctx: CommandContext,
  entry: (sessionKey: string) => Promise<SessionEntry | undefined>,
): Promise<string | undefined> {
  const channel = String(ctx.channel ?? '').trim().toLowerCase();
  const addresses = [ctx.from, ctx.to].filter((a): a is string => typeof a === 'string');
  const inGroup =
    addresses.some((a) => kindOfAddress(channel, a) === 'group' || /(^|:)(group|channel):/.test(a)) ||
    (!!ctx.sessionKey && parseSessionKey(ctx.sessionKey).form === 'group');
  if (inGroup) return NOT_HERE;

  const owner = ctx.senderIsOwner === true || !!ctx.gatewayClientScopes?.includes('operator.admin');
  if (LOCAL.has(channel)) return owner ? undefined : NOT_OWNER;

  const owners = ctx.config?.commands?.ownerAllowFrom;
  if (!Array.isArray(owners) || owners.length === 0 || owners.includes('*')) return NO_OWNER;
  if (ctx.senderIsOwner !== true) return NOT_OWNER;

  // A direct chat: the address says so, or the stored session does.
  if (kindOfAddress(channel, ctx.from) === 'direct') return undefined;
  if (!ctx.sessionKey) return NOT_HERE;
  const chat = await memoryAllowed(
    { sessionKey: ctx.sessionKey, provider: channel, chatId: ctx.from },
    { entry, allowed: new Set(), groupsInSession: () => [] },
  );
  return chat.on && chat.kind === 'direct' ? undefined : NOT_HERE;
}

/** The chat part of an id, without anything a chat app would act on. */
const shownId = (id: string): string => id.replace(/[\p{C}\s]/gu, '');

function label(gid: string, seen?: SeenGroup): string {
  const [platform, ...chat] = shownId(gid).split(':');
  const name = seen && typeof seen.name === 'string' ? cleanName(seen.name) : '';
  const since = typeof seen?.first === 'string' ? `, first seen ${cleanName(seen.first)}` : '';
  return `${name || 'Group'} (${platform} ${chat.join(':')}${since})`;
}

function list(dir: string): string {
  const { allowed, jobs, broken } = readAllowed(dir);
  const seen = listSeen(dir);
  const known = new Set(seen.map((e) => normalizeId(e.id)));
  const lines = seen.map((e) => `${e.n}. ${label(e.id, e)}: ${allowed.has(normalizeId(e.id)) ? 'on' : 'off'}.`);
  for (const gid of [...allowed].sort()) if (!known.has(gid)) lines.push(`${label(gid)}: on.`);
  const out = [HEAD];
  if (broken) out.push(`${GROUPS_FILE} cannot be read, so no group is allowed.`);
  if (!lines.length) out.push('I have not seen a group yet. Write to me in the group once, then try again.');
  out.push(...lines, `Scheduled jobs and heartbeats: ${jobs ? 'on' : 'off'}.`);
  out.push('To change: allow <number>, block <number>, remove <number>, allow jobs, block jobs.');
  return out.join('\n');
}

/** A shell that the agent runs. The owner's commands refuse it. */
export const inAgentShell = (): boolean => process.env.OPENCLAW_SHELL === 'exec';

/** `args` is what follows the command. The caller has checked who is asking. */
export function groupsCommand(dir: string, args: string, blocked: () => void = () => {}): string {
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
      if (verb !== 'allow') blocked();
      return verb === 'allow'
        ? 'Scheduled jobs and heartbeats: on. This also covers jobs that somebody made in a group.'
        : 'Scheduled jobs and heartbeats: off.';
    }
    const entry = listSeen(dir).find((e) => String(e.n) === target || normalizeId(e.id) === normalizeId(target));
    // A full id works too, also for a group that is not on the list.
    const at = target.indexOf(':');
    const gid = entry ? normalizeId(entry.id) : at > 0 ? groupId(target.slice(0, at), target.slice(at + 1)) : undefined;
    if (!gid) return `There is no group with this number.\n${list(dir)}`;
    const shown = label(gid, entry);
    setAllowed(dir, gid, verb === 'allow');
    if (verb !== 'allow') blocked();
    if (verb === 'remove') {
      removeSeen(dir, gid);
      return `${shown}: off and removed from the list.`;
    }
    return verb === 'allow'
      ? `${shown}: on. Everybody in this group who can talk to me can now read, change and add to your memory.`
      : `${shown}: off. I no longer use memory there. What is already stored stays.`;
  } catch {
    return 'Nothing was changed: the group files in ~/.totalreclaw cannot be read or written.';
  }
}

/** The sentence for the owner, once, after a group that is not allowed was seen. */
export function pendingNotice(dir: string): string | undefined {
  if (noticeGiven(dir)) return undefined;
  const { allowed } = readAllowed(dir);
  const count = seenGroups(dir).filter((e) => !allowed.has(normalizeId(e.id))).length;
  if (!count) return undefined;
  return `${NOTICE_START} You use me in ${count === 1 ? '1 group' : `${count} groups`}. To allow one, send /${COMMAND}.`;
}

/** What to put into the context of a direct turn so that the owner gets it. */
export const noticeContext = (sentence: string): string =>
  `## TotalReclaw notice\nStart your answer with this sentence, word for word: "${sentence}"`;

/** Did an answer to the owner carry the notice? Only then it counts as given. */
export function carriesNotice(answer: string): boolean {
  const plain = answer.replace(/[*_`"]/g, '').replace(/\s+/g, ' ');
  return plain.includes(NOTICE_START) && plain.includes(`/${COMMAND}`);
}
