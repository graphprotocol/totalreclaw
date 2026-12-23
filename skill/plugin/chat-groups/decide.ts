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
  /** The owner's switch for scheduled jobs. */
  jobs?: boolean;
  /** Groups whose messages reached this session since its last reset. */
  groupsInSession?(sessionKey: string): readonly string[];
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
const MAX_DEPTH = 10;

const clean = (v: unknown): string => (typeof v === 'string' ? v.trim().toLowerCase() : '');

export function groupId(platform: unknown, chatId: unknown): string | undefined {
  const p = clean(platform);
  let c = clean(chatId);
  if (c.startsWith(`${p}:`)) c = c.slice(p.length + 1);
  c = c.replace(/^(group|channel):/, '').replace(/:(topic|thread):.*$/, '');
  return p && c ? `${p}:${c}` : undefined;
}

/** What a chat address alone says; undefined when it does not tell. */
export function kindOfAddress(platform: unknown, chatId: unknown): 'direct' | 'group' | undefined {
  const p = clean(platform);
  const c = groupId(p, chatId)?.slice(p.length + 1);
  if (!c) return undefined;
  if (p === 'telegram') return c.startsWith('-') ? 'group' : /^\d+$/.test(c) ? 'direct' : undefined;
  if (p === 'slack') return c[0] === 'd' ? 'direct' : c[0] === 'c' || c[0] === 'g' ? 'group' : undefined;
  if (c.endsWith('@g.us')) return 'group';
  return undefined;
}

export interface ParsedKey {
  /** `main` also stands for the shared `global` session. */
  form: 'group' | 'direct' | 'main' | 'subagent' | 'job' | 'other';
  groupId?: string;
}

export function parseSessionKey(sessionKey: string): ParsedKey {
  const key = clean(sessionKey);
  if (key === 'global') return { form: 'main' };
  const parts = key.split(':');
  if (parts[0] !== 'agent' || parts.length < 3) return { form: 'other' };
  const rest = parts.slice(2);
  if (rest[0] === 'subagent') return { form: 'subagent' };
  if (rest.includes('cron')) return { form: 'job' };
  // Group before direct: a peer id can then only turn memory off.
  const at = rest.findIndex((p) => p === 'group' || p === 'channel');
  if (at >= 0) {
    return { form: 'group', groupId: at > 0 ? groupId(rest[0], rest.slice(at + 1).join(':')) : undefined };
  }
  const old = rest.findIndex((p) => p.endsWith('@g.us') || p.startsWith('guild-'));
  if (old >= 0) {
    const platform = old > 0 ? rest[0] : 'whatsapp';
    const id = rest[old].startsWith('guild-') ? rest[old + 1]?.replace(/^channel-/, '') : rest[old];
    return { form: 'group', groupId: groupId(platform, id) };
  }
  if (rest.includes('direct') || rest.includes('dm')) return { form: 'direct' };
  if (rest[0] === 'main' && (rest.length === 1 || rest[1] === 'thread' || rest[1] === 'topic')) {
    return { form: 'main' };
  }
  return { form: 'other' };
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
    return await decide(turn, lookups, new Set());
  } catch {
    return off('lookup_failed');
  }
}

async function decide(turn: TurnContext, lookups: Lookups, seen: Set<string>): Promise<Decision> {
  const sessionKey = turn.sessionKey?.trim();
  if (!sessionKey) return off('no_session_key');
  if (seen.has(sessionKey) || seen.size >= MAX_DEPTH) return off('parent_loop');
  seen.add(sessionKey);

  const key = parseSessionKey(sessionKey);
  // Nothing tells where a scheduled job was made, so it gets memory only with the owner's switch.
  const job = key.form === 'job' || turn.trigger === 'cron' || !!turn.jobId;
  if (job && !lookups.jobs) return off('scheduled_job');

  // Another session asks: that one must be allowed too.
  if (turn.inputProvenance?.kind === 'inter_session') {
    const source = await decide({ sessionKey: turn.inputProvenance.sourceSessionKey }, lookups, new Set(seen));
    if (!source.on) return off('asked_by_a_session_without_memory', source.kind, source.groupId);
  }

  const entry = await lookups.entry(sessionKey);
  const parents = [entry?.spawnedBy, entry?.parentSessionKey].filter((p): p is string => !!p);
  for (const parent of parents) {
    const from = await decide({ sessionKey: parent }, lookups, new Set(seen));
    if (!from.on) return off('parent_without_memory', from.kind, from.groupId);
  }

  const provider = clean(turn.provider);
  const local = LOCAL_PROVIDERS.has(provider);
  const allow = (gid: string | undefined): Decision =>
    gid && lookups.allowed.has(gid)
      ? { on: true, reason: 'allowed_group', kind: 'group', groupId: gid }
      : off('group_not_allowed', 'group', gid);

  if (key.form === 'group') return allow(key.groupId);

  // From here the key names no group. One can still be in this turn or session.
  const platform = local ? clean(entry?.channel) : provider || clean(entry?.channel);
  const groups = [...(lookups.groupsInSession?.(sessionKey) ?? [])];
  const here = groupId(platform, turn.chatId);
  if (!local && here && (kindOfAddress(platform, turn.chatId) === 'group' || here === groupId(platform, entry?.groupId))) {
    groups.push(here);
  }
  // `origin` follows each message on 2026.6.11; `chatType` there does not.
  const chatType = clean(entry?.origin?.chatType ?? entry?.chatType);
  const entrySaysGroup = chatType === 'group' || chatType === 'channel' || chatType === 'thread';
  if (key.form !== 'direct' && !local && entrySaysGroup) {
    const gid = groupId(platform, entry?.groupId);
    if (!gid) return off('group_not_allowed', 'group');
    groups.push(gid);
  }
  const blocked = groups.find((g) => !lookups.allowed.has(g));
  if (blocked) return off('group_not_allowed', 'group', blocked);
  if (groups.length) return { on: true, reason: 'allowed_group', kind: 'group', groupId: groups[0] };

  const direct: Decision = { on: true, reason: 'direct', kind: 'direct' };
  switch (key.form) {
    case 'direct':
      return direct;
    case 'job':
      return { ...direct, reason: 'jobs_allowed' };
    case 'subagent':
      return parents.length ? { ...direct, reason: 'parent' } : off('parent_unknown');
    case 'main':
      // A chat platform that gives no chat type could be a group.
      return !provider || local || chatType === 'direct' || chatType === 'dm' ? direct : off('no_chat_type');
    default:
      if (local) return direct;
      return parents.length ? { ...direct, reason: 'parent' } : off('unknown_session');
  }
}
