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
  memoryAllowed,
  normalizeId,
  parseSessionKey,
  type SessionEntry,
  type TurnContext,
} from '../chat-groups/decide.js';
import { allowedSince, readAllowed, readClosed, readMarks } from '../chat-groups/files.js';

/** In the marks of a session: a job or heartbeat started it. */
const JOB_MARK = 'job:';
const GROUP_TYPES = new Set(['group', 'channel', 'thread']);

/** What the lines of a run say, more than the plugin's hooks are told. */
export interface ReaderTurn extends TurnContext {
  /** The recorded prompt says a group, whatever the session entry says now. */
  groupChat?: boolean;
  /** Neither its start line nor its prompt says what started the run. */
  unnamedSource?: boolean;
  /** The times of the lines that the message rests on: its own and its question's. */
  at?: Array<string | undefined>;
}

/** `unknown`: what kind of chat it is cannot be read now. */
export type MayRead = 'yes' | 'no' | 'unknown';

/**
 * Make one before each use: `sessions.json` of each agent is read once, and each
 * different turn is asked once. `dir` is the TotalReclaw folder.
 */
export function chatGate(dir: string): (turn: ReaderTurn) => Promise<MayRead> {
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

  type Chat = { read: MayRead; groups: string[] };
  const asked = new Map<string, Promise<Chat>>();
  const no: Chat = { read: 'no', groups: [] };

  /** Is memory on for this chat now? `groups`: the ones whose text it holds. */
  const chatNow = async (turn: ReaderTurn): Promise<Chat> => {
    const { allowed, jobs } = readAllowed(dir);
    const marked = (key: string): string[] => readMarks(dir)[key] ?? [];
    const key = parseSessionKey(turn.sessionKey ?? '');
    // It may be a job or a heartbeat in the main session.
    if (turn.unnamedSource && key.form === 'main' && !jobs) return no;
    const groups: string[] = key.form === 'group' && key.groupId ? [key.groupId] : [];
    // A session is reset or shared; the prompt of the turn keeps its chat.
    if (turn.groupChat) {
      const chat = turn.chatId?.toLowerCase() ?? '';
      const platform = turn.provider || key.platform;
      const ids = chat ? [platform && groupId(platform, chat), chat.includes(':') && normalizeId(chat)] : [];
      // Without a usable id it cannot be an allowed one.
      const named = ids.find((id): id is string => !!id && allowed.has(id));
      if (!named) return no;
      groups.push(named);
    }
    const decision = await memoryAllowed(turn, {
      entry,
      allowed,
      jobs,
      groupsInSession: (key) => marked(key).filter((gid) => gid !== JOB_MARK),
      startedByJob: (key) => marked(key).includes(JOB_MARK),
    });
    if (decision.groupId) groups.push(decision.groupId);
    for (const gid of marked(turn.sessionKey ?? '')) if (gid !== JOB_MARK) groups.push(normalizeId(gid));
    if (decision.on) return { read: 'yes', groups };
    return { read: decision.reason === 'lookup_failed' ? 'unknown' : 'no', groups };
  };

  /**
   * Was memory on when it was said? Text from before a group was allowed, and
   * from a turn without memory, is never read.
   */
  const saidWhileOn = (turn: ReaderTurn, groups: string[]): boolean => {
    const sessionKey = turn.sessionKey ?? '';
    const own = readClosed(dir, sessionKey);
    const base = baseKey(sessionKey);
    const ranges = base === sessionKey ? own.ranges : [...own.ranges, ...readClosed(dir, base).ranges];
    const floor = Math.max(own.before, ...groups.map((gid) => allowedSince(dir, gid)));
    return (turn.at ?? [undefined]).every((at) => isReadable(at, ranges, floor));
  };

  return async (turn) => {
    const { at: _times, ...chat } = turn;
    const id = JSON.stringify(chat);
    let found = asked.get(id);
    if (!found) asked.set(id, (found = chatNow(chat)));
    const { read, groups } = await found;
    if (read !== 'yes') return read;
    try {
      return saidWhileOn(turn, groups) ? 'yes' : 'no';
    } catch {
      return 'unknown';
    }
  };
}
