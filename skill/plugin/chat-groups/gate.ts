/**
 * The group rule at the plugin's entries: what the host says about a turn goes
 * into `memoryAllowed`. Memory works in direct chats. Groups need to be allowed
 * by the owner.
 */
import { groupId, isJobTurn, kindOfAddress, memoryAllowed, parseSessionKey } from './decide.js';
import type { Decision, SessionEntry, TurnContext } from './decide.js';
import { closeRange, endOpen, isReadable, openRange } from './closed.js';
import type { Range } from './closed.js';
import { inChat } from '../memory/pin-confirm.js';
import {
  addMark, allowedSince, jobsAllowedSince, clearMark, noteSeen, readAllowed, readClosed, readMarks, replaceBrokenMarks, setClosed, startMarks,
} from './files.js';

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
    if (read) return (await read.call(session, { sessionKey, agentId })) ?? undefined;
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
  /** The marks file was replaced: what was kept in memory is older than the new limit. */
  onRepair?: () => void;
}) {
  const { dir } = opts;
  /** What only the start of a turn tells; the tools of that turn need it too. */
  const turns = new Map<string, Pick<TurnContext, 'trigger' | 'jobId' | 'inputProvenance'>>();
  const told = new Set<string>();
  /** Sessions whose last turn was a job or heartbeat. */
  const jobSessions = new Set<string>();
  /** By session id: the turn started without memory, and keeps that also after a reset. */
  const offStart = new Map<string, Decision>();
  /** Where the running turn of a session began, and where the last one ended. */
  const turnFrom = new Map<string, number>();
  const lastEnd = new Map<string, number>();
  /** Marks and ranges that could not be saved: kept here, and memory stays off. */
  const heldMarks = new Map<string, Set<string>>();
  const heldClosed = new Map<string, Range[]>();

  /** Set when the marks file could not be created at the start. */
  let notBefore = 0;
  const capMap = (map: Map<string, unknown>): void => {
    for (const key of map.keys()) {
      if (map.size <= TURNS_KEPT) break;
      map.delete(key);
    }
  };

  const groupsOf = (key: string): string[] => [...new Set([...(readMarks(dir)[key] ?? []), ...(heldMarks.get(key) ?? [])])];
  const startedByJob = (key: string): boolean => !!readMarks(dir)[key]?.includes(JOB_MARK);

  const notSaved = (): void => {
    if (told.has('unsaved')) return;
    told.add('unsaved');
    opts.log('memory is off for a session: the list of sessions with a group message cannot be written');
  };

  function mark(key: string, gid: string): void {
    try {
      addMark(dir, key, gid);
      heldMarks.get(key)?.delete(gid);
    } catch {
      heldMarks.set(key, (heldMarks.get(key) ?? new Set()).add(gid));
      notSaved();
    }
  }

  const closedOf = (key: string): { ranges: Range[]; before: number } => {
    const saved = readClosed(dir, key);
    const held = heldClosed.get(key);
    return held ? { ranges: [...saved.ranges, ...held], before: saved.before } : saved;
  };

  function update(key: string, change: (ranges: Range[]) => Range[]): void {
    let next: Range[] | undefined;
    try {
      const { ranges } = closedOf(key);
      next = change(ranges);
      if (JSON.stringify(next) !== JSON.stringify(ranges) || heldClosed.has(key)) setClosed(dir, key, next);
      heldClosed.delete(key);
    } catch {
      heldClosed.set(key, next ?? change(heldClosed.get(key) ?? []));
      notSaved();
    }
  }

  /** Something of this session still waits to be saved. */
  function unsaved(key: string): boolean {
    for (const gid of heldMarks.get(key) ?? []) mark(key, gid);
    if (heldClosed.has(key)) update(key, (ranges) => ranges);
    return !!heldMarks.get(key)?.size || heldClosed.has(key);
  }

  /** A broken marks file is replaced once, so that direct chats work again. */
  function repair(): void {
    try {
      if (replaceBrokenMarks(dir)) {
        opts.onRepair?.();
        opts.log('the list of sessions with a group message was broken: moved aside, nothing said before now is read');
      }
    } catch {
      // It cannot be read or written at all: the decision is off.
    }
  }

  /**
   * A sub-agent can hold what its parent was told, so it takes the parent's mark
   * with it. Whether a job started it is stamped at the spawn.
   */
  async function copyMarks(child: string): Promise<void> {
    if (parseSessionKey(child).form !== 'subagent') return;
    const seen = new Set([child]);
    let key = child;
    for (let depth = 0; depth < PARENT_DEPTH; depth++) {
      const entry = await opts.entry(key);
      const parent = entry?.spawnedBy ?? entry?.parentSessionKey;
      if (!parent || seen.has(parent)) return;
      seen.add(parent);
      for (const gid of groupsOf(parent)) {
        if (gid !== JOB_MARK && !groupsOf(child).includes(gid)) mark(child, gid);
      }
      key = parent;
    }
  }

  /** `chatOnly`: who is in the chat, not what kind of turn asks. */
  async function check(turn: TurnContext, sessionId?: string, chatOnly = false): Promise<Decision> {
    repair();
    // A failure here shows again in the decision, which is then off.
    if (turn.sessionKey) await copyMarks(turn.sessionKey).catch(() => {});
    const start = chatOnly ? undefined : turns.get(sessionId || turn.sessionKey || '');
    const { allowed, jobs } = readAllowed(dir);
    const decision = await memoryAllowed(
      // What the caller says about this turn wins over what its start said.
      {
        ...turn,
        ...start,
        trigger: turn.trigger ?? start?.trigger,
        jobId: turn.jobId ?? start?.jobId,
        inputProvenance: turn.inputProvenance ?? start?.inputProvenance,
      },
      {
        entry: opts.entry,
        allowed,
        jobs,
        groupsInSession: (key) => groupsOf(key).filter((gid) => gid !== JOB_MARK),
        startedByJob: chatOnly ? startedByJob : (key) => jobSessions.has(key) || startedByJob(key),
      },
    );
    if (decision.reason === 'lookup_failed' && !told.has('lookup')) {
      told.add('lookup');
      opts.log('memory is off: the chat type of a session could not be read');
    }
    const started = !chatOnly && sessionId ? offStart.get(sessionId) : undefined;
    if (started) return started;
    if (decision.on && turn.sessionKey && unsaved(turn.sessionKey)) return { ...decision, on: false, reason: 'lookup_failed' };
    return decision;
  }

  const textAt = (messages: unknown, pick: (at: number[]) => number, role?: string): number | undefined => {
    const at = (Array.isArray(messages) ? messages : [])
      .filter((m) => !role || (m as Loose)?.role === role)
      .map((m) => Number((m as Loose)?.timestamp))
      .filter(Number.isFinite);
    return at.length ? pick(at) : undefined;
  };

  const fromHook = (ctx: Loose): TurnContext => ({
    sessionKey: ctx.sessionKey,
    provider: ctx.messageProvider,
    chatId: ctx.chatId,
    trigger: ctx.trigger,
    jobId: ctx.jobId,
    inputProvenance: ctx.inputProvenance,
  });

  /** What the session is, whatever the turn that asks: for reading older text. */
  async function chat(ctx: unknown): Promise<Decision> {
    const c = (ctx ?? {}) as Loose;
    return check({ sessionKey: c.sessionKey, provider: c.messageProvider, chatId: c.chatId }, undefined, true);
  }

  /**
   * Off because of who is in the chat: a group that is not allowed. Only then is
   * everything of the session closed; else a turn closes only itself.
   */
  const groupOff = (decision: Decision, key: string): boolean =>
    !decision.on && decision.kind === 'group' && !groupsOf(key).length;

  /** Nothing up to then of a group's own session: it was not allowed yet. */
  const floorOf = (key: string, before: number): number => {
    const parsed = parseSessionKey(key);
    before = Math.max(before, notBefore);
    // A job's session: nothing from before jobs were allowed.
    if (parsed.form === 'job' || startedByJob(key)) return Math.max(before, jobsAllowedSince(dir));
    if (parsed.form !== 'group' || !parsed.groupId) return before;
    return Math.max(before, allowedSince(dir, parsed.groupId));
  };

  /** The test for one session: may a text said at this time be read? */
  function readableAt(sessionKey: string): (saidAt: unknown) => boolean {
    try {
      const { ranges, before } = closedOf(sessionKey);
      const floor = floorOf(sessionKey, before);
      return (saidAt) => isReadable(saidAt, ranges, floor);
    } catch {
      return () => false;
    }
  }

  /** The group's name, as the stored session has it. */
  async function noteName(gid: string, sessionKey: string): Promise<void> {
    const entry = (await opts.entry(sessionKey)) as Loose | undefined;
    if (entry?.subject) noteSeen(dir, gid, entry.subject);
  }

  const hook = async (ctx: unknown): Promise<Decision> => {
    const c = (ctx ?? {}) as Loose;
    const decision = await check(fromHook(c), c.sessionId);
    if (!decision.on && decision.groupId && c.sessionKey) await noteName(decision.groupId, c.sessionKey).catch(() => {});
    return decision;
  };

  /** The service starts. At the first start, automatic memory begins with new messages. */
  function start(): void {
    repair();
    try {
      if (startMarks(dir)) opts.log('automatic memory begins with new messages');
    } catch {
      notBefore = Date.now();
      opts.log('the list of sessions without memory cannot be written: nothing said before now is read');
    }
  }

  return {
    start,
    check,
    /** A hook of a turn. */
    hook,
    chat,
    readableAt,

    /**
     * A turn starts. Without memory, everything it says is closed from here on,
     * saved before the turn goes on.
     */
    async beginTurn(event: unknown, ctx: unknown): Promise<Decision> {
      const c = (ctx ?? {}) as Loose;
      this.startTurn(event, ctx);
      offStart.delete(c.sessionId);
      if (c.sessionKey) unsaved(c.sessionKey);
      const decision = await hook(ctx);
      if (c.sessionId && !decision.on) offStart.set(c.sessionId, decision);
      capMap(offStart);
      const key: string = c.sessionKey;
      if (!key) return decision;
      const last = Math.max(textAt((event as Loose)?.messages, (at) => Math.max(...at)) ?? 0, lastEnd.get(key) ?? 0);
      // Not known (no history): a little before now, so the turn's own message is in.
      const from = last ? last + 1 : Date.now() - 10_000;
      turnFrom.set(key, from);
      capMap(turnFrom);
      if (!decision.on) {
        const all = groupOff(await chat(ctx), key);
        update(key, (ranges) => openRange(ranges, all ? 0 : from));
      } else update(key, (ranges) => endOpen(ranges, Math.max(from - 1, Date.now() - 60_000)));
      return decision;
    },

    /**
     * A turn ended. `on`: it may be read. `groupOff`: the session is of a group
     * that is not allowed, so nothing of it is read, now or later.
     */
    async endTurn(ctx: unknown, messages?: unknown[]): Promise<{ on: boolean; groupOff: boolean }> {
      const c = (ctx ?? {}) as Loose;
      const turn = await hook(ctx);
      const session = await chat(ctx);
      const key: string = c.sessionKey;
      const all = !!key && groupOff(session, key);
      const on = turn.on && session.on;
      if (key) {
        const now = Date.now();
        const waiting = unsaved(key);
        if (!on) {
          // The turn's own messages: from the last one of the person on.
          const list = Array.isArray(messages) ? messages : [];
          const own = list.slice(list.map((m) => (m as Loose)?.role).lastIndexOf('user'));
          const first = textAt(own, (at) => Math.min(...at));
          const newest = textAt(own, (at) => Math.max(...at)) ?? 0;
          const started = turnFrom.get(key) ?? first ?? now;
          const from = all ? 0 : Math.min(started, first ?? started);
          update(key, (ranges) => closeRange(ranges, from, Math.max(now, newest)));
        }
        lastEnd.set(key, now);
        capMap(lastEnd);
        return { on: on && !waiting && !unsaved(key), groupOff: all };
      }
      return { on, groupOff: all };
    },

    /** Is the chat of this session a group that is not allowed? */
    async chatState(ctx: unknown): Promise<{ on: boolean; groupOff: boolean }> {
      const decision = await chat(ctx);
      const key: string | undefined = (ctx as Loose)?.sessionKey;
      return { on: decision.on, groupOff: !!key && groupOff(decision, key) };
    },

    /** The chat is off: everything said up to now is closed. */
    close(sessionKey: string): void {
      update(sessionKey, (ranges) => closeRange(ranges, 0, Date.now()));
    },

    /**
     * The history without what was said where memory was off. The places stay
     * (an emptied message), so that the read marks still count.
     */
    readable(sessionKey: string, messages: unknown[]): unknown[] {
      const may = readableAt(sessionKey);
      return messages.map((m) => (may((m as Loose)?.timestamp) ? m : {}));
    },

    /** A sub-agent starts: a job counts when it started it, not one the parent has later. */
    spawned(event: unknown, ctx: unknown): void {
      const child: string = (ctx as Loose)?.childSessionKey ?? (event as Loose)?.childSessionKey;
      const parent: string = (ctx as Loose)?.requesterSessionKey;
      if (!child || !parent) return;
      try {
        for (const gid of groupsOf(parent)) if (gid !== JOB_MARK) mark(child, gid);
        if (jobSessions.has(parent) || startedByJob(parent)) mark(child, JOB_MARK);
      } catch {
        mark(child, JOB_MARK);
      }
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
        repair();
        mark(sessionKey, gid ?? `${String(c.channelId ?? '').toLowerCase()}:unknown`);
      }
      return false;
    },

    reset(ctx: unknown): void {
      const sessionKey = (ctx as Loose)?.sessionKey;
      if (!sessionKey) return;
      try {
        // A turn that still runs keeps the answer it had.
        const id = (ctx as Loose)?.sessionId;
        if (groupsOf(sessionKey).length) {
          if (id) offStart.set(id, { on: false, reason: 'group_message', kind: 'group' });
          update(sessionKey, (ranges) => openRange(ranges, turnFrom.get(sessionKey) ?? Date.now()));
        }
        heldMarks.delete(sessionKey);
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
                // What the call asks the user belongs to this chat.
                return inChat(ctx, () => tool.execute(...args));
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
