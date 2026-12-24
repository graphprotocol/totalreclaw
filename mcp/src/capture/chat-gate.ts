/**
 * The group rule for the reader of the session files. Memory works in direct
 * chats. Groups need to be allowed by the owner. The decision itself is the
 * plugin's (`chat-groups/decide.ts`); this reads what it asks for from disk.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  groupId,
  memoryAllowed,
  normalizeId,
  parseSessionKey,
  type SessionEntry,
  type TurnContext,
} from '../chat-groups/decide.js';
import { readAllowed, readMarks } from '../chat-groups/files.js';

/** In the marks of a session: a job or heartbeat started it. */
const JOB_MARK = 'job:';
const GROUP_TYPES = new Set(['group', 'channel', 'thread']);

/** What the lines of a run say, more than the plugin's hooks are told. */
export interface ReaderTurn extends TurnContext {
  /** The recorded prompt says a group, whatever the session entry says now. */
  groupChat?: boolean;
  /** Neither its start line nor its prompt says what started the run. */
  unnamedSource?: boolean;
}

/** `unknown`: what kind of chat it is cannot be read now. */
export type MayRead = 'yes' | 'no' | 'unknown';

/**
 * One per poll: `sessions.json` of each agent is read once.
 * `dir` is the TotalReclaw folder.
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

  return async (turn) => {
    const { allowed, jobs } = readAllowed(dir);
    const marked = (key: string): string[] => readMarks(dir)[key] ?? [];
    const key = parseSessionKey(turn.sessionKey ?? '');
    // It may be a job or a heartbeat in the main session.
    if (turn.unnamedSource && key.form === 'main' && !jobs) return 'no';
    // A session is reset or shared; the prompt of the turn keeps its chat.
    if (turn.groupChat) {
      const chat = turn.chatId?.toLowerCase() ?? '';
      const platform = turn.provider || key.platform;
      const ids = chat ? [platform && groupId(platform, chat), chat.includes(':') && normalizeId(chat)] : [];
      // Without a usable id it cannot be an allowed one.
      if (!ids.some((id) => id && allowed.has(id))) return 'no';
    }
    const decision = await memoryAllowed(turn, {
      entry,
      allowed,
      jobs,
      groupsInSession: (key) => marked(key).filter((gid) => gid !== JOB_MARK),
      startedByJob: (key) => marked(key).includes(JOB_MARK),
    });
    if (decision.on) return 'yes';
    return decision.reason === 'lookup_failed' ? 'unknown' : 'no';
  };
}
