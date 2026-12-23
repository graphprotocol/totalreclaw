/**
 * The group rule for the reader of the session files. Memory works in direct
 * chats. Groups need to be allowed by the owner. The decision itself is the
 * plugin's (`chat-groups/decide.ts`); this reads what it asks for from disk.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { memoryAllowed, type SessionEntry, type TurnContext } from '../chat-groups/decide.js';
import { readAllowed, readMarks } from '../chat-groups/files.js';

/** In the marks of a session: a job or heartbeat started it. */
const JOB_MARK = 'job:';
const GROUP_TYPES = new Set(['group', 'channel', 'thread']);

/** `unknown`: what kind of chat it is cannot be read now. */
export type MayRead = 'yes' | 'no' | 'unknown';

/**
 * One per poll: `sessions.json` of each agent is read once.
 * `dir` is the TotalReclaw folder.
 */
export function chatGate(dir: string): (turn: TurnContext) => Promise<MayRead> {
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
