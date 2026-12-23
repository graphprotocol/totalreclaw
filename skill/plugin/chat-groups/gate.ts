/**
 * The group rule at the plugin's entries: what the host says about a turn goes
 * into `memoryAllowed`. Memory works in direct chats. Groups need to be allowed
 * by the owner.
 */
import { groupId, isJobTurn, kindOfAddress, memoryAllowed, parseSessionKey } from './decide.js';
import type { Decision, SessionEntry, TurnContext } from './decide.js';
import { addMark, clearMark, noteSeen, readAllowed, readFloor, readMarks, setFloor } from './files.js';

const GROUP_NOTE =
  'I do not use memory in group chats, so I did not save that. Tell me in our direct chat. ' +
  'The owner can also allow this group there with /totalreclaw-groups.';
const JOB_NOTE = 'Memory is off for scheduled jobs. The owner can allow them with /totalreclaw-groups allow jobs.';

/** What a tool answers when memory is off. It never says whether a memory exists. */
export function offAnswer(decision: Decision): { error: string; user_note: string } {
  if (decision.kind === 'group') return { error: 'memory_off_in_group', user_note: GROUP_NOTE };
  return { error: 'memory_off', user_note: decision.reason === 'scheduled_job' ? JOB_NOTE : 'Memory is off in this chat.' };
}

/** The one line in the context of a turn without memory. */
export const offLine = (decision: Decision): string =>
  `TotalReclaw memory is off in this turn. If asked to save, find or forget something, say: "${offAnswer(decision).user_note}"`;

type Loose = Record<string, any>;

/** The stored session entry, with whichever call this host has. */
export function sessionEntryReader(api: unknown): (sessionKey: string) => Promise<SessionEntry | undefined> {
  return async (sessionKey) => {
    const host = api as Loose;
    const session = host.runtime?.agent?.session;
    const agentId = sessionKey.startsWith('agent:') ? sessionKey.split(':')[1] : 'main';
    const read = session?.getSessionEntryAsync ?? session?.getSessionEntry;
    if (read) return (await read({ sessionKey, agentId })) ?? undefined;
    if (!session?.loadSessionStore) throw new Error('this host gives no session entries');
    return session.loadSessionStore(session.resolveStorePath(host.config?.session?.store, { agentId }))[sessionKey];
  };
}

const TURNS_KEPT = 500;
/** In the marks of a session: a job or heartbeat started it. */
const JOB_MARK = 'job:';
const PARENT_DEPTH = 10;

export function createChatGate(opts: {
  dir: string;
  entry: (sessionKey: string) => Promise<SessionEntry | undefined>;
  log: (line: string) => void;
}) {
  const { dir } = opts;
  /** What only the start of a turn tells; the tools of that turn need it too. */
  const turns = new Map<string, Pick<TurnContext, 'trigger' | 'jobId' | 'inputProvenance'>>();
  const told = new Set<string>();
  /** Sessions whose last turn was a job or heartbeat. */
  const jobSessions = new Set<string>();
  const children = new Set<string>();

  const startedByJob = (key: string): boolean => jobSessions.has(key) || !!readMarks(dir)[key]?.includes(JOB_MARK);

  /**
   * A sub-agent can hold what its parent was told, so it takes the parent's mark
   * with it. A reset of the parent does not end the child's mark.
   */
  async function copyMarks(child: string): Promise<void> {
    if (parseSessionKey(child).form !== 'subagent') return;
    // A job counts when it started the child, not when the parent has one later.
    const isNew = !children.has(child);
    children.add(child);
    const marks = readMarks(dir);
    const seen = new Set([child]);
    let key = child;
    for (let depth = 0; depth < PARENT_DEPTH; depth++) {
      const entry = await opts.entry(key);
      const parent = entry?.spawnedBy ?? entry?.parentSessionKey;
      if (!parent || seen.has(parent)) return;
      seen.add(parent);
      if (isNew && jobSessions.has(parent) && !marks[child]?.includes(JOB_MARK)) addMark(dir, child, JOB_MARK);
      for (const gid of marks[parent] ?? []) {
        if (!marks[child]?.includes(gid)) addMark(dir, child, gid);
      }
      key = parent;
    }
  }

  async function check(turn: TurnContext, sessionId?: string): Promise<Decision> {
    // A failure here shows again in the decision, which is then off.
    if (turn.sessionKey) await copyMarks(turn.sessionKey).catch(() => {});
    const start = turns.get(sessionId || turn.sessionKey || '');
    const { allowed, jobs } = readAllowed(dir);
    const decision = await memoryAllowed(
      { ...turn, ...start, inputProvenance: turn.inputProvenance ?? start?.inputProvenance },
      {
        entry: opts.entry,
        allowed,
        jobs,
        groupsInSession: (key) => (readMarks(dir)[key] ?? []).filter((gid) => gid !== JOB_MARK),
        startedByJob,
      },
    );
    if (decision.reason === 'lookup_failed' && !told.has('lookup')) {
      told.add('lookup');
      opts.log('memory is off: the chat type of a session could not be read');
    }
    return decision;
  }

  const fromHook = (ctx: Loose): TurnContext => ({
    sessionKey: ctx.sessionKey,
    provider: ctx.messageProvider,
    chatId: ctx.chatId,
    trigger: ctx.trigger,
    jobId: ctx.jobId,
    inputProvenance: ctx.inputProvenance,
  });

  /** Floors that could not be written: kept for this process. */
  const floors = new Map<string, number>();
  const floorOf = (key: string): number | undefined => {
    const inMemory = floors.get(key);
    try {
      const stored = readFloor(dir, key);
      return stored === undefined ? inMemory : Math.max(stored, inMemory ?? 0);
    } catch {
      return Number.MAX_SAFE_INTEGER;
    }
  };

  /** The group's name, as the stored session has it. */
  async function noteName(gid: string, sessionKey: string): Promise<void> {
    const entry = (await opts.entry(sessionKey)) as Loose | undefined;
    if (entry?.subject) noteSeen(dir, gid, entry.subject);
  }

  return {
    check,
    /** A hook of a turn. */
    hook: async (ctx: unknown): Promise<Decision> => {
      const c = (ctx ?? {}) as Loose;
      const decision = await check(fromHook(c), c.sessionId);
      if (!decision.on && decision.groupId && c.sessionKey) await noteName(decision.groupId, c.sessionKey).catch(() => {});
      return decision;
    },

    /** A turn without memory just ended: nothing from before now is read later. */
    closed(sessionKey: string): void {
      const now = Date.now();
      floors.set(sessionKey, now);
      try {
        setFloor(dir, sessionKey, now);
      } catch {
        opts.log('the list of sessions with a group message cannot be written');
      }
    },

    /**
     * The history without what was said up to the last turn without memory. The
     * places stay (an emptied message), so that the read marks still count. A
     * message without a time counts as old.
     */
    readable(sessionKey: string, messages: unknown[]): unknown[] {
      const floor = floorOf(sessionKey);
      if (floor === undefined) return messages;
      return messages.map((m) => (Number((m as Loose)?.timestamp) > floor ? m : {}));
    },
    /** A tool call, checked when the tool runs. */
    tool: (ctx: unknown): Promise<Decision> => {
      const c = (ctx ?? {}) as Loose;
      return check(
        {
          sessionKey: c.sessionKey,
          provider: c.messageChannel,
          chatId: c.deliveryContext?.to,
          inputProvenance: c.inputProvenance,
        },
        c.sessionId,
      );
    },

    startTurn(event: unknown, ctx: unknown): void {
      const c = (ctx ?? {}) as Loose;
      // 2026.6.11 gives no source field; the prompt of such a turn says it.
      const asked = String((event as Loose)?.prompt ?? '').startsWith('[Inter-session message');
      const info = {
        trigger: c.trigger,
        jobId: c.jobId,
        inputProvenance: c.inputProvenance ?? (asked ? { kind: 'inter_session' } : undefined),
      };
      for (const key of [c.sessionId, c.sessionKey]) if (key) turns.set(key, info);
      if (c.sessionKey) {
        if (isJobTurn({ ...info, provider: c.messageProvider })) jobSessions.add(c.sessionKey);
        else jobSessions.delete(c.sessionKey);
      }
      for (const key of turns.keys()) {
        if (turns.size <= TURNS_KEPT) break;
        turns.delete(key);
      }
    },

    /**
     * An incoming message. A group message is noted for the owner's list, and
     * marks a session that is not the group's own. Returns whether memory is on
     * for the chat it came from.
     */
    message(event: unknown, ctx: unknown): boolean {
      const e = (event ?? {}) as Loose;
      const c = (ctx ?? {}) as Loose;
      const sessionKey: string = c.sessionKey ?? e.sessionKey ?? '';
      const key = parseSessionKey(sessionKey);
      const isGroup =
        key.form === 'group' ||
        kindOfAddress(c.channelId, c.conversationId) === 'group' ||
        /(^|:)(group|channel):/.test(String(e.from ?? ''));
      if (!isGroup) return true;
      const gid = key.groupId ?? groupId(c.channelId, c.conversationId);
      noteSeen(dir, gid, e.metadata?.channelName);
      if (gid && readAllowed(dir).allowed.has(gid)) return true;
      // A session of one group can get messages of another one.
      if (sessionKey && !(key.form === 'group' && key.groupId === gid)) {
        try {
          addMark(dir, sessionKey, gid ?? `${String(c.channelId ?? '').toLowerCase()}:unknown`);
        } catch {
          // The file cannot be read, so memory is off already.
        }
      }
      return false;
    },

    reset(ctx: unknown): void {
      const sessionKey = (ctx as Loose)?.sessionKey;
      if (!sessionKey) return;
      floors.delete(sessionKey);
      try {
        clearMark(dir, sessionKey);
      } catch {
        opts.log('the list of sessions with a group message cannot be read');
      }
    },

    /**
     * The plugin api with the rule at both memory surfaces: every tool registered
     * through it, and the search manager that the host calls itself.
     */
    guard<T>(api: T): T {
      const host = api as Loose;
      return {
        registerTool: (factory: (ctx: unknown) => Loose, o?: unknown) =>
          host.registerTool((ctx: unknown) => {
            const tool = factory(ctx);
            return {
              ...tool,
              execute: async (...args: unknown[]) => {
                const decision = await this.tool(ctx);
                if (!decision.on) return { content: [{ type: 'text', text: JSON.stringify(offAnswer(decision)) }] };
                return tool.execute(...args);
              },
            };
          }, o),
        registerMemoryCapability: (capability: Loose) =>
          host.registerMemoryCapability({
            ...capability,
            runtime: {
              ...capability.runtime,
              getMemorySearchManager: async (params: unknown) => {
                const found = await capability.runtime.getMemorySearchManager(params);
                return found.manager ? { ...found, manager: guardManager(found.manager) } : found;
              },
            },
          }),
      } as T;
    },
  };

  function guardManager(manager: Loose): Loose {
    return {
      ...manager,
      search: async (query: string, o?: Loose) =>
        (await check({ sessionKey: o?.sessionKey })).on ? manager.search(query, o) : [],
      readFile: async (params: Loose) =>
        (await check({ sessionKey: params.sessionKey })).on
          ? manager.readFile(params)
          : { text: '', path: params.relPath, truncated: false, from: 1, lines: 0 },
    };
  }
}
