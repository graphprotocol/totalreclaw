// GENERATED from skill/plugin/chat-groups/decide.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * May this turn use memory? Memory works in direct chats. Groups need to be
 * allowed by the owner. Off unless a rule says on.
 *
 * No imports: the MCP server uses the same rule for its session files.
 * Cases shared with the other clients: tests/parity/fixtures/chat-groups-v1.json.
 */

export type ChatKind = 'direct' | 'group' | 'unknown';

/** What the host says about the running turn. Every field is optional. */
export interface TurnContext {
  sessionKey?: string;
  /** `messageProvider` (hooks) or `messageChannel` (tools). */
  provider?: string;
  /** This turn's own chat: hook `chatId`, or tool `deliveryContext.to`. */
  chatId?: string;
  trigger?: string;
  jobId?: string;
  inputProvenance?: { kind?: string; sourceSessionKey?: string };
}

export interface SessionEntry {
  chatType?: string;
  origin?: { chatType?: string };
  groupId?: string;
  channel?: string;
  spawnedBy?: string;
  parentSessionKey?: string;
}

export interface Lookups {
  /** The stored session entry; undefined when there is none. May throw. */
  entry(sessionKey: string): SessionEntry | undefined | Promise<SessionEntry | undefined>;
  /** The groups the owner allowed, as `<platform>:<chat id>`, lower case. */
  allowed: ReadonlySet<string>;
  /** The owner's switch for scheduled jobs and heartbeats. */
  jobs?: boolean;
  /** Groups whose messages reached this session since its last reset. */
  groupsInSession(sessionKey: string): readonly string[];
  /** Is this session in a job or heartbeat turn, or was it started by one? */
  startedByJob?(sessionKey: string): boolean;
}

export interface Decision {
  on: boolean;
  /** For the log. Holds no id. */
  reason: string;
  kind: ChatKind;
  /** Set when one group is in the way: the owner can allow it. */
  groupId?: string;
}

/** Surfaces of the machine or account itself. */
const LOCAL_PROVIDERS = new Set(['webchat', 'cli', 'tui', 'desktop', 'local']);
/** Not a chat: the host woke the agent. 2026.6.11 runs a main-session job this way. */
const EVENT_PROVIDERS = new Set(['heartbeat', 'cron-event', 'exec-event']);
const ADDRESS_WORDS = /^(group|channel|room|conversation|chat):/;
const MAX_DEPTH = 10;

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');

export function groupId(platform: unknown, chatId: unknown): string | undefined {
  const p = clean(platform);
  let c = clean(chatId);
  if (c.startsWith(`${p}:`)) c = c.slice(p.length + 1);
  c = c.replace(ADDRESS_WORDS, '');
  // A Telegram topic or a Slack thread follows its group. A Discord thread is
  // its own place.
  if (p !== 'discord') c = c.replace(/:(topic|thread):.*$/, '');
  return p && c ? `${p}:${c}` : undefined;
}

/** One spelling for a `<platform>:<chat id>`, wherever it came from. */
export function normalizeId(id: string): string {
  const at = id.indexOf(':');
  return (at > 0 ? groupId(id.slice(0, at), id.slice(at + 1)) : undefined) ?? clean(id);
}

/** What a chat address alone says; undefined when it does not tell. */
export function kindOfAddress(platform: unknown, chatId: unknown): 'direct' | 'group' | undefined {
  const p = clean(platform);
  const c = groupId(p, chatId)?.slice(p.length + 1);
  if (!c) return undefined;
  if (p === 'telegram' && /^-?\d+$/.test(c)) return c.startsWith('-') ? 'group' : 'direct';
  if (p === 'slack' && /^[dcg]/.test(c)) return c[0] === 'd' ? 'direct' : 'group';
  if (c.endsWith('@g.us')) return 'group';
  const raw = clean(chatId);
  return /^(group|channel):/.test(raw.startsWith(`${p}:`) ? raw.slice(p.length + 1) : raw) ? 'group' : undefined;
}

export interface ParsedKey {
  /** `main` stands for every session of the agent that names no chat. */
  form: 'group' | 'direct' | 'main' | 'subagent' | 'job' | 'other';
  groupId?: string;
  platform?: string;
}

/** The key without the end that a helper run of the host adds to it. */
export const baseKey = (sessionKey: string): string => sessionKey.trim().replace(/:active-memory:[^:]+$/i, '');

export function parseSessionKey(sessionKey: string): ParsedKey {
  const key = clean(baseKey(sessionKey));
  if (key === 'global') return { form: 'main' };
  const parts = key.split(':');
  if (parts[0] !== 'agent' || parts.length < 3) return { form: 'other' };
  const rest = parts.slice(2);
  if (rest[0] === 'subagent') return { form: 'subagent' };
  if (rest.includes('cron')) return { form: 'job' };
  // Group before direct: a peer id can then only turn memory off.
  const at = rest.findIndex((p) => p === 'group' || p === 'channel');
  if (at >= 0) {
    const platform = at > 0 ? rest[0] : undefined;
    return { form: 'group', platform, groupId: platform ? groupId(platform, rest.slice(at + 1).join(':')) : undefined };
  }
  const old = rest.findIndex((p) => p.endsWith('@g.us') || p.startsWith('guild-'));
  if (old >= 0) {
    const platform = old > 0 ? rest[0] : 'whatsapp';
    const id = rest[old].startsWith('guild-') ? rest[old + 1]?.replace(/^channel-/, '') : rest[old];
    return { form: 'group', platform, groupId: groupId(platform, id) };
  }
  // `direct:<peer>`, `<channel>:direct:<peer>`, `<channel>:<account>:direct:<peer>`.
  const direct = rest.slice(0, 3).findIndex((p) => p === 'direct' || p === 'dm');
  if (direct >= 0) {
    // A peer that is a group address makes it a group.
    const platform = direct > 0 ? rest[0] : undefined;
    const peer = rest.slice(direct + 1).join(':');
    return platform && kindOfAddress(platform, peer) === 'group'
      ? { form: 'group', platform, groupId: groupId(platform, peer) }
      : { form: 'direct' };
  }
  if (rest[0] === 'main' && (rest.length === 1 || rest[1] === 'thread' || rest[1] === 'topic')) {
    return { form: 'main' };
  }
  if (rest[0] === 'explicit' || rest[0] === 'dashboard' || (rest[0] === 'global' && rest.length === 1)) {
    return { form: 'main' };
  }
  return { form: 'other' };
}

/** Do the signals of the turn itself say job or heartbeat? */
export function isJobTurn(turn: TurnContext): boolean {
  const trigger = clean(turn.trigger);
  // 'event': OpenClaw 2026.12.18 names a turn that a system event started so.
  return trigger === 'cron' || trigger === 'heartbeat' || trigger === 'event' || !!turn.jobId || EVENT_PROVIDERS.has(clean(turn.provider));
}

const off = (reason: string, kind: ChatKind = 'unknown', gid?: string): Decision => ({
  on: false,
  reason,
  kind,
  ...(gid ? { groupId: gid } : {}),
});

/** Never throws: when something cannot be read, the answer is off. */
export async function memoryAllowed(turn: TurnContext, lookups: Lookups): Promise<Decision> {
  try {
    return await decide(turn, lookups, new Set(), false);
  } catch {
    return off('lookup_failed');
  }
}

/** The platform an address names itself, as in `telegram:-100`. */
function addressPlatform(chat: string): string | undefined {
  const named = /^([a-z][a-z0-9_-]*):./.exec(chat)?.[1];
  return named && !ADDRESS_WORDS.test(`${named}:`) && named !== 'agent' && named !== 'user' ? named : undefined;
}

/** `related`: the session asked for this turn, or started this session. */
async function decide(turn: TurnContext, lookups: Lookups, seen: Set<string>, related: boolean): Promise<Decision> {
  const sessionKey = turn.sessionKey ? baseKey(turn.sessionKey) : '';
  if (!sessionKey) return off('no_session_key');
  const lower = sessionKey.toLowerCase();
  if (seen.has(lower) || seen.size >= MAX_DEPTH) return off('parent_loop');
  seen.add(lower);

  const key = parseSessionKey(sessionKey);
  const provider = clean(turn.provider);
  // Nothing tells where a job was made, so it gets memory only with the owner's switch.
  const job = key.form === 'job' || isJobTurn(turn) || !!lookups.startedByJob?.(sessionKey);
  if (job && !lookups.jobs) return off('scheduled_job');

  // Another session asks: that one must be allowed too.
  if (turn.inputProvenance?.kind === 'inter_session') {
    const source = turn.inputProvenance.sourceSessionKey;
    const from = await decide({ sessionKey: source }, lookups, new Set(seen), true);
    if (!from.on) return off('asked_by_a_session_without_memory', from.kind, from.groupId);
  }

  const entry = (await lookups.entry(sessionKey)) ?? (lower === sessionKey ? undefined : await lookups.entry(lower));
  // A session that asked or started something has an entry.
  if (related && !entry && key.form === 'main') return off('unknown_session');
  const parents = [entry?.spawnedBy, entry?.parentSessionKey].filter((p): p is string => !!p);
  for (const parent of parents) {
    const from = await decide({ sessionKey: parent }, lookups, new Set(seen), true);
    if (!from.on) return off('parent_without_memory', from.kind, from.groupId);
  }
  if (key.form === 'subagent' && !parents.length) return off('parent_unknown');

  const local = LOCAL_PROVIDERS.has(provider);
  const chatProvider = local || EVENT_PROVIDERS.has(provider) ? '' : provider;
  const entryChannel = clean(entry?.channel);

  // Every group that the key, the turn, the entry or a noted message names must be allowed.
  const groups: Array<string | undefined> = [];
  if (key.form === 'group') groups.push(key.groupId);
  const chat = clean(turn.chatId);
  const platform = chatProvider || addressPlatform(chat) || (local ? '' : entryChannel);
  const here = chat.startsWith('agent:') ? undefined : groupId(platform, chat);
  // `origin` follows each message on 2026.6.11; `chatType` there does not.
  const chatType = clean(entry?.origin?.chatType ?? entry?.chatType);
  // The id of an entry typed direct says nothing: 2026.12.18 keeps a group's id there.
  const entryId = chatType === 'direct' || chatType === 'dm' ? undefined : groupId(platform, entry?.groupId);
  if (here && (kindOfAddress(platform, chat) === 'group' || here === entryId)) groups.push(here);
  const entrySaysGroup = chatType === 'group' || chatType === 'channel' || chatType === 'thread';
  if (entrySaysGroup) {
    groups.push(groupId(entryChannel || key.platform || chatProvider, entry?.groupId));
  }
  groups.push(...lookups.groupsInSession(sessionKey).map(normalizeId));
  if (lower !== sessionKey) groups.push(...lookups.groupsInSession(lower).map(normalizeId));
  if (groups.some((g) => !g || !lookups.allowed.has(g))) {
    return off('group_not_allowed', 'group', groups.find((g) => !!g && !lookups.allowed.has(g)));
  }

  const direct: Decision = { on: true, reason: 'direct', kind: 'direct' };
  const answer: Decision = groups.length
    ? { on: true, reason: 'allowed_group', kind: 'group', groupId: groups[0] }
    : direct;
  switch (key.form) {
    case 'group':
    case 'direct':
      return answer;
    case 'subagent':
      return groups.length ? answer : { ...direct, reason: 'parent' };
    case 'job':
      return groups.length ? answer : { ...direct, reason: 'jobs_allowed' };
    case 'main': {
      // A chat platform that gives no chat type could be a group.
      const platformOfChat = chatProvider || (LOCAL_PROVIDERS.has(entryChannel) ? '' : entryChannel);
      const known = local || !platformOfChat || groups.length > 0 || chatType === 'direct' || chatType === 'dm';
      return known ? answer : off('no_chat_type');
    }
    default:
      if (groups.length || local) return answer;
      return parents.length ? { ...direct, reason: 'parent' } : off('unknown_session');
  }
}
