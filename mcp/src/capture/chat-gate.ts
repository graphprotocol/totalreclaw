/**
 * The group rule for the reader of the session files. Memory works in direct
 * chats. Groups need to be allowed by the owner. The decision itself is the
 * plugin's (`chat-groups/decide.ts`); this reads what it asks for from disk.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isReadable } from '../chat-groups/closed.js';
import {
  baseKey,
  groupId,
  kindOfAddress,
  memoryAllowed,
  normalizeId,
  parseSessionKey,
  type SessionEntry,
  type TurnContext,
} from '../chat-groups/decide.js';
import {
  allowedSince,
  jobsAllowedSince,
  GROUPS_FILE,
  MARKS_FILE,
  noteSeen,
  readAllowed,
  readClosed,
  readMarks,
  replaceBrokenMarks,
  startReaderMarks,
  seenGroups,
  type SeenGroup,
} from '../chat-groups/files.js';

/** In the marks of a session: a job or heartbeat started it. */
const JOB_MARK = 'job:';
const GROUP_TYPES = new Set(['group', 'channel', 'thread']);

/** What the lines of a run say, more than the plugin's hooks are told. */
export interface ReaderTurn extends TurnContext {
  /** The prompt has the host's "Conversation info" block, which speaks of this turn's chat. */
  namesChat?: boolean;
  /** What the prompt says outright: a group, or not. */
  groupChat?: boolean;
  /** The group's name, as the prompt gives it. */
  chatName?: string;
  /** Neither its start line nor its prompt says what started the run. */
  unnamedSource?: boolean;
  /** The times of the lines that the message rests on: its own and its question's. */
  at?: Array<string | undefined>;
}

/** `unknown`: what kind of chat it is cannot be read now. */
export type MayRead = 'yes' | 'no' | 'unknown';

let jobSkipped = false;

/** Did this program leave a job or heartbeat out? For the status. */
export const jobsNotSaved = (dir: string): boolean => jobSkipped && !readAllowed(dir).jobs;

let marksFailed = false;

/** Did the last poll read nothing because of the marks file? For the status. */
export const marksNotUsable = (): boolean => marksFailed;
/** The reader reads nothing now for another reason: the last answer is old. */
export const clearMarksFailure = (): void => {
  marksFailed = false;
};

/** Groups that sent messages and that the owner has not allowed. */
export function skippedGroups(dir: string): SeenGroup[] {
  const { allowed } = readAllowed(dir);
  return seenGroups(dir).filter((group) => !allowed.has(group.id));
}

export interface GateNotes {
  /** Something is wrong with a file of the group rule. */
  warn?: (message: string) => void;
  /** Nothing of this group is saved. */
  skipped?: (gid: string) => void;
}

/** How many sessions back a sub-agent's parents are looked at. */
const MAX_PARENTS = 10;

const once = <K, V>(read: (key: K) => V): ((key: K) => V) => {
  const known = new Map<K, V>();
  return (key) => {
    if (!known.has(key)) known.set(key, read(key));
    return known.get(key)!;
  };
};

/**
 * Make one per poll, and a new one after a model call: each file is read once and
 * each different turn is asked once. `dir` is the TotalReclaw folder.
 */
export function chatGate(dir: string, notes: GateNotes = {}): (turn: ReaderTurn) => Promise<MayRead> {
  try {
    // A damaged marks file would keep every chat unread: it is moved aside, as
    // the plugin does, and nothing said before now is read.
    if (replaceBrokenMarks(dir)) {
      notes.warn?.(`${MARKS_FILE} was damaged: moved aside to ${MARKS_FILE}.broken; nothing said before now is read`);
    }
    // The first start with the rule records its time: what was said before is not read.
    startReaderMarks(dir);
    marksFailed = false;
  } catch {
    marksFailed = true;
    notes.warn?.(`${MARKS_FILE} cannot be read or written; nothing is read until it can`);
    return async () => 'unknown';
  }
  const file = once((_: null) => readAllowed(dir));
  const allMarks = once((_: null) => readMarks(dir));
  const closedOf = once((key: string) => readClosed(dir, key));
  const since = once((gid: string) => allowedSince(dir, gid));
  const stores = new Map<string, Record<string, SessionEntry>>();

  const entry = (sessionKey: string): SessionEntry | undefined => {
    const agent = /^agent:([^:]+):/i.exec(sessionKey)?.[1] ?? 'main';
    if (!/^[\w.-]+$/.test(agent) || agent.startsWith('.')) throw new Error('not an agent id');
    let store = stores.get(agent);
    if (!store) {
      // Missing or damaged: this throws, and the answer is `unknown`.
      const file = path.join(os.homedir(), '.openclaw', 'agents', agent, 'sessions', 'sessions.json');
      store = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, SessionEntry>;
      stores.set(agent, store);
    }
    const found = store[sessionKey];
    // This reader also reads old text, so a session that ever was a group one
    // counts as one: `chatType` keeps that on 2026.6.11, `origin` does not.
    if (found && GROUP_TYPES.has(String(found.chatType).toLowerCase())) {
      return { ...found, origin: { ...found.origin, chatType: found.chatType } };
    }
    return found;
  };

  const jobsSince = once((_: null) => jobsAllowedSince(dir));
  /** `asJob`: only the owner's jobs switch lets it through. */
  type Chat = { read: MayRead; groups: string[]; asJob?: boolean };
  const asked = new Map<string, Promise<Chat>>();
  const no: Chat = { read: 'no', groups: [] };

  /**
   * The groups of the sessions that started this one. What a sub-agent holds was
   * said there, so it counts from when those were allowed.
   */
  const parentGroups = (sessionKey: string): string[] => {
    const found: string[] = [];
    let key = sessionKey;
    for (let depth = 0; depth < MAX_PARENTS; depth++) {
      const own = entry(key);
      const parent = own?.spawnedBy ?? own?.parentSessionKey;
      if (!parent) break;
      const parsed = parseSessionKey(parent);
      const above = entry(parent);
      if (parsed.form === 'group' && parsed.groupId) found.push(parsed.groupId);
      else if (above && GROUP_TYPES.has(String(above.chatType).toLowerCase())) {
        const gid = groupId(above.channel ?? parsed.platform, above.groupId);
        if (gid) found.push(gid);
      }
      key = parent;
    }
    return found;
  };

  const skip = (gid: string | undefined, turn: ReaderTurn): void => {
    if (!gid) return;
    let name = turn.chatName;
    try {
      name ??= (entry(turn.sessionKey ?? '') as { subject?: string } | undefined)?.subject;
    } catch {
      // The name is a help only.
    }
    noteSeen(dir, gid, name);
    notes.skipped?.(gid);
  };

  /** Is memory on for this chat now? `groups`: the ones whose text it holds. */
  const chatNow = async (turn: ReaderTurn): Promise<Chat> => {
    const { allowed, jobs, broken } = file(null);
    if (broken) notes.warn?.(`${GROUPS_FILE} cannot be read; no group is allowed`);
    const marked = (key: string): string[] => allMarks(null)[key] ?? [];
    const key = parseSessionKey(turn.sessionKey ?? '');
    // It may be a job or a heartbeat in the main session.
    if (turn.unnamedSource && key.form === 'main' && !jobs) {
      jobSkipped = true;
      return no;
    }
    const groups: string[] = key.form === 'group' && key.groupId ? [key.groupId] : [];
    // A session is reset or shared; the prompt of the turn keeps its chat.
    const chat = turn.chatId?.toLowerCase() ?? '';
    const platform = turn.provider || key.platform;
    const kind = platform && chat ? kindOfAddress(platform, chat) : undefined;
    if (turn.groupChat || kind === 'group') {
      const ids = chat ? [platform && groupId(platform, chat), chat.includes(':') && normalizeId(chat)] : [];
      // Without a usable id it cannot be an allowed one.
      const named = ids.find((id): id is string => !!id && allowed.has(id));
      if (!named) {
        skip(ids.find((id): id is string => !!id), turn);
        return no;
      }
      groups.push(named);
    } else if (turn.namesChat && turn.groupChat === undefined && !kind && key.form === 'main') {
      // Neither the prompt nor the id tells: only a session that is surely direct.
      const type = String(entry(turn.sessionKey ?? '')?.chatType).toLowerCase();
      if (type !== 'direct' && type !== 'dm') return no;
    }
    const lookups = {
      entry,
      allowed,
      groupsInSession: (key: string) => marked(key).filter((gid) => gid !== JOB_MARK),
      startedByJob: (key: string) => marked(key).includes(JOB_MARK),
    };
    const decision = await memoryAllowed(turn, { ...lookups, jobs });
    if (decision.groupId) groups.push(decision.groupId);
    if (decision.reason === 'group_not_allowed') skip(decision.groupId, turn);
    if (decision.reason === 'scheduled_job') jobSkipped = true;
    groups.push(...parentGroups(turn.sessionKey ?? ''));
    for (const gid of marked(turn.sessionKey ?? '')) if (gid !== JOB_MARK) groups.push(normalizeId(gid));
    if (decision.on) {
      const asJob =
        jobs && ((turn.unnamedSource && key.form === 'main') || !(await memoryAllowed(turn, { ...lookups, jobs: false })).on);
      return { read: 'yes', groups, asJob };
    }
    return { read: decision.reason === 'lookup_failed' ? 'unknown' : 'no', groups };
  };

  /**
   * Was memory on when it was said? Text from before a group or jobs were allowed, and
   * from a turn without memory, is never read.
   */
  const saidWhileOn = (turn: ReaderTurn, { groups, asJob }: Chat): boolean => {
    const sessionKey = turn.sessionKey ?? '';
    const own = closedOf(sessionKey);
    const base = baseKey(sessionKey);
    const ranges = base === sessionKey ? own.ranges : [...own.ranges, ...closedOf(base).ranges];
    const floor = Math.max(own.before, asJob ? jobsSince(null) : 0, ...groups.map(since));
    return (turn.at ?? [undefined]).every((at) => isReadable(at, ranges, floor));
  };

  return async (turn) => {
    const { at: _times, ...chat } = turn;
    const id = JSON.stringify(chat);
    let found = asked.get(id);
    // A session store that cannot be read: not known, so it waits.
    if (!found) asked.set(id, (found = chatNow(chat).catch((): Chat => ({ read: 'unknown', groups: [] }))));
    const answer = await found;
    if (answer.read !== 'yes') return answer.read;
    try {
      return saidWhileOn(turn, answer) ? 'yes' : 'no';
    } catch {
      return 'unknown';
    }
  };
}
