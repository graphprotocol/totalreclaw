/**
 * The owner's command `/totalreclaw-groups` (and `openclaw totalreclaw groups`),
 * and the one-time notice. Not a tool: the agent cannot call it, so text in a
 * page or a memory cannot allow a group.
 */
import { inAgentShell } from './agent-shell.js';
import { memoryAllowed, kindOfAddress, normalizeId, parseSessionKey } from './decide.js';
import type { SessionEntry } from './decide.js';
import { countNoticeTry, noticeGiven, readAllowed, seenGroups, setNoticeGiven } from './files.js';
import { HEAD, groupWords } from './owner-list.js';

export const COMMAND = 'totalreclaw-groups';
const TERMINAL = 'openclaw totalreclaw groups';
const NOT_HERE = `Please use this command in our direct chat, or run \`${TERMINAL}\` in the terminal.`;
const NOT_OWNER = 'Only the owner can use this command.';
const NO_OWNER = `No owner is set for chat commands (commands.ownerAllowFrom). Run \`${TERMINAL}\` in the terminal.`;
const NOTICE_START = 'New: I no longer use memory in group chats.';

/** Surfaces of the machine or account itself. */
const LOCAL = new Set(['webchat', 'cli', 'tui', 'desktop', 'local']);

/** The part of the OpenClaw config that names the owner. */
export interface OwnerConfig {
  commands?: { ownerAllowFrom?: unknown };
}

/** What the host tells a command handler. */
export interface CommandContext {
  channel?: string;
  from?: string;
  to?: string;
  sessionKey?: string;
  senderId?: string;
  senderIsOwner?: boolean;
  gatewayClientScopes?: string[];
  config?: OwnerConfig;
}

/**
 * The entries of `commands.ownerAllowFrom` that can name one person. An entry
 * with a wildcard names everybody, so it names no owner.
 */
function ownerEntries(...configs: (OwnerConfig | undefined)[]): string[] {
  const list = configs.map((c) => c?.commands?.ownerAllowFrom).find((l) => l !== undefined);
  return (Array.isArray(list) ? list : [])
    .map((e) => String(e ?? '').trim().toLowerCase())
    .filter((e) => e && !e.includes('*'));
}

/**
 * Is exactly this sender named, for this channel? The host's owner flag alone
 * is not enough for this command.
 */
function isNamed(entries: string[], channel: string, senderId: unknown): boolean {
  const id = String(senderId ?? '').trim().toLowerCase();
  if (!id) return false;
  const prefixes = channel === 'telegram' ? ['telegram', 'tg'] : [channel];
  return entries.some((entry) => {
    const prefix = prefixes.find((p) => entry.startsWith(`${p}:`));
    return (prefix ? entry.slice(prefix.length + 1).replace(/^user:/, '').trim() : entry) === id;
  });
}

/**
 * The owner's own chat, as far as a hook can tell: a surface of the machine, or
 * a sender that the config names. The caller has checked that it is direct.
 */
export function isOwnersChat(ctx: unknown, config: OwnerConfig | undefined): boolean {
  const c = (ctx ?? {}) as { messageProvider?: string; senderId?: string };
  const channel = String(c.messageProvider ?? '').trim().toLowerCase();
  return LOCAL.has(channel) || isNamed(ownerEntries(config), channel, c.senderId);
}

/**
 * Undefined when the sender may run the command here; else the line to answer
 * with. Only the owner, on their own surface or in a direct chat.
 */
export async function refusal(
  ctx: CommandContext,
  entry: (sessionKey: string) => Promise<SessionEntry | undefined>,
  pluginConfig?: OwnerConfig,
): Promise<string | undefined> {
  const channel = String(ctx.channel ?? '').trim().toLowerCase();
  const addresses = [ctx.from, ctx.to].filter((a): a is string => typeof a === 'string');
  const inGroup =
    addresses.some((a) => kindOfAddress(channel, a) === 'group' || /(^|:)(group|channel):/.test(a)) ||
    (!!ctx.sessionKey && parseSessionKey(ctx.sessionKey).form === 'group');
  if (inGroup) return NOT_HERE;

  const owner = ctx.senderIsOwner === true || !!ctx.gatewayClientScopes?.includes('operator.admin');
  if (LOCAL.has(channel)) return owner ? undefined : NOT_OWNER;

  const entries = ownerEntries(ctx.config, pluginConfig);
  if (!entries.length) return NO_OWNER;
  if (ctx.senderIsOwner !== true || !isNamed(entries, channel, ctx.senderId)) return NOT_OWNER;

  // A direct chat: the address says so, or the stored session does.
  if (kindOfAddress(channel, ctx.from) === 'direct') return undefined;
  if (!ctx.sessionKey) return NOT_HERE;
  const chat = await memoryAllowed(
    { sessionKey: ctx.sessionKey, provider: channel, chatId: ctx.from },
    { entry, allowed: new Set(), groupsInSession: () => [] },
  );
  return chat.on && chat.kind === 'direct' ? undefined : NOT_HERE;
}

export { inAgentShell };

/** The owner knows the rule now. */
function knows(dir: string): void {
  try {
    if (!noticeGiven(dir)) setNoticeGiven(dir);
  } catch {
    // Only the notice would be repeated.
  }
}

/** `args` is what follows the command. The caller has checked who is asking. */
export function groupsCommand(dir: string, args: string): string {
  knows(dir);
  return groupWords(dir, args);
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

export { countNoticeTry };

/** Did an answer to the owner carry the notice? Only then it counts as given. */
export function carriesNotice(answer: string): boolean {
  const plain = answer.replace(/[*_`"]/g, '').replace(/\s+/g, ' ');
  return plain.includes(NOTICE_START) && plain.includes(`/${COMMAND}`);
}
