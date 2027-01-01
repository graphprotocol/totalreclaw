/**
 * The writing part of `totalreclaw_import`. It goes on after the tool has
 * answered, one job at a time, and lives in memory only: after a restart the
 * same file is imported again, and what is stored is skipped.
 */
import { randomUUID } from 'node:crypto';

import path from 'node:path';

import { captureLock } from '../capture/capture-state.js';
import { buildV1ClaimBlob } from '../claims-helper.js';
import { checkWrite, type GuardCore } from '../forget/guard.js';
import { MAX_BATCH_BYTES, MAX_BATCH_CALLS, sendFactGroups, reportBatches, type FactGroup } from '../forget/write-path.js';
import { isQuotaExceededError, shortErrorMessage } from '../tools/write-errors.js';
import type { MemoryScope, MemorySource, MemoryTypeV1, MemoryVolatility } from '../v1-types.js';
import { encrypt } from './crypto.js';
import { liveDecayScore } from './decay.js';
import type { FileMemory, ImportDeps, ImportResult, Item } from './import-own.js';
import { encodeRecordKeyed, type FactPayload } from './protobuf.js';
import { ClientTooOld, WriteRejected, refusalIn } from './refused.js';
import { watchSends } from './import-last-send.js';
import { addsTo, formOf, Known, type Form, type StoredMemory } from './import-same.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { busyIn, busyMayHaveArrived } from './relay-busy.js';

/**
 * Bytes of one operation here, more than elsewhere: an import is long. Measured
 * on staging; the first batch that is certainly not stored ends it for the run.
 */
export const IMPORT_BATCH_BYTES = 60_000;
/** How often the time of a send that goes on is written again. */
const NOTE_EVERY_MS = 20 * 1000;
/** After this long the tool answers, and the import goes on: hosts stop waiting. */
const ANSWER_AFTER_MS = 40 * 1000;
/** Failed batches in a row before it gives up, and the wait after the first. */
const MAX_FAILURES = 3;
const FAILURE_WAIT_MS = 10 * 1000;
/** A busy service only makes it wait, as long as it asks, within these bounds. */
const SHORTEST_BUSY_WAIT_MS = 60 * 1000;
const LONGEST_BUSY_WAIT_MS = 65 * 60 * 1000;
/** A long wait goes in steps, so that a closed app ends it. */
const WAIT_STEP_MS = 5 * 1000;

export type StopReason = 'quota_exceeded' | 'client_unsupported' | 'failed' | 'unconfirmed' | 'unavailable' | 'account_changed' | 'closed' | 'model_not_loaded' | 'list_unreadable' | 'lock_lost' | 'user' | 'refused' | 'other_sending';

export interface Written {
  stored: number;
  forgottenMeanwhile: number;
  notStored: number;
  /** Could not be made into a record: another run does not help. */
  cannotStore: number;
  unconfirmed: number;
  /** Not tried in this call. */
  left: number;
  /** Left out by the check by meaning: forgotten. */
  forgotten: Item[];
  /** Written by this process while the import ran. */
  alreadyThere: number;
  otherDetails: number;
  notConfirmed: number;
  /** Copies taken up because the first one was left out. */
  promoted: Item[];
  /** Copies that are not written for a reason of their own. */
  leftOut: Item[];
  stopped?: StopReason;
  error?: unknown;
}

export interface ImportJob {
  digest: string;
  /** The token that started it. */
  token: string;
  total: number;
  stored: number;
  stop?: StopReason;
  /** True while it sits out a busy service or a failed send. */
  waiting?: boolean;
  /** Waiting for the last import to show, before the account is read. */
  settling?: boolean;
  /** Who else sends, from the moment the wait ended. */
  sends?: ReturnType<typeof watchSends>;
  /** When it goes on after a busy service, while it waits for that. */
  goesOnAt?: number;
  /** Ends a pause at once. */
  wake?: () => void;
  /** The last answer, once it has ended. */
  result?: ImportResult;
  done: Promise<void>;
}

let current: ImportJob | null = null;

export const currentImport = (): ImportJob | null => current;

/** How far a running import is, or null. */
export function importProgress(): { imported: number; total: number } | null {
  return current && !current.result && !current.stop ? { imported: current.stored, total: current.total } : null;
}

/** The user asked: the batch being sent finishes, nothing is sent after it. */
export function stopImport(job: ImportJob): void {
  job.stop ??= 'user';
  job.wake?.();
}

/** For tests, and when the account changes: nothing more is sent. */
export function dropImport(): void {
  if (current) current.stop = 'account_changed';
  current = null;
}

/** Every free text of a memory that is stored with it. */
export function otherTexts(m: FileMemory): Record<string, unknown> {
  const out: Record<string, unknown> = { agent_name: m.agent_name, session_id: m.session_id, import_source: m.import_source };
  for (const [i, e] of (m.entities ?? []).entries()) {
    out[`entity ${i + 1}`] = e.name;
    out[`entity ${i + 1} role`] = e.role;
  }
  // Numbered, not named by path: two paths can spell the same name.
  let part = 0;
  const walk = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') out[`metadata ${++part}`] = String(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        out[`metadata ${++part}`] = key;
        walk(inner);
      }
    }
  };
  walk(m.metadata);
  return out;
}

/**
 * Why a memory of the file must not be written: `request` when it reads as a
 * request to forget something, `forgotten` when it says something the user
 * forgot. Its text is checked, also by meaning when `embedding` is given, and
 * every other stored text by its words.
 */
export function forgetCheck(
  guard: GuardCore,
  m: FileMemory,
  embedding: number[] | null,
  entries: Parameters<typeof checkWrite>[3],
): 'request' | 'forgotten' | null {
  const others = Object.values({ reasoning: m.reasoning, ...otherTexts(m) }).filter(
    (t): t is string => typeof t === 'string' && t !== '',
  );
  const found = [checkWrite(guard, m.text, embedding, entries), ...others.map((t) => checkWrite(guard, t, null, entries))];
  if (found.some((f) => f?.decision === 'request')) return 'request';
  // The id of a file only leaves a memory out. It never releases an entry.
  if (m.id !== undefined && entries.some((e) => e.id === m.id)) return 'forgotten';
  return found.some((f) => f !== null) ? 'forgotten' : null;
}

/** A wait that a stop ends at once. */
export async function pauseJob(deps: ImportDeps, job: ImportJob, ms: number): Promise<void> {
  // A stop that came before has nothing left to wake.
  if (job.stop) return;
  const sleep = deps.sleep ?? ((time: number) => new Promise<void>((resolve) => setTimeout(resolve, time)));
  await Promise.race([sleep(ms), new Promise<void>((resolve) => { job.wake = resolve; })]);
}

export function startImport(
  deps: ImportDeps,
  opts: {
    digest: string;
    token: string;
    items: Item[];
    /** Run under the lock before the first send; what it gives is written. */
    before?: (job: ImportJob) => Promise<Item[]>;
    finish: (written: Written) => ImportResult;
    failed: (error: unknown) => ImportResult;
  },
): ImportJob | null {
  // One import at a time on this computer, also from another program.
  const lock = captureLock(path.join(deps.stateDir, 'import.lock'), { goneMs: LOCK_GONE_MS });
  if (!lock.take()) return null;
  const renew = setInterval(lock.renew, LOCK_RENEW_MS);
  renew.unref();
  const job: ImportJob = { digest: opts.digest, token: opts.token, total: opts.items.length, stored: 0, done: Promise.resolve() };
  current = job;
  job.done = (opts.before ? opts.before(job) : Promise.resolve(opts.items))
    .then((items) => {
      job.total = items.length;
      return write(deps, job, items, lock.isMine);
    })
    .then(opts.finish)
    .catch(opts.failed)
    .then((result) => {
      clearInterval(renew);
      lock.release();
      job.result = result;
    });
  return job;
}

/** Resolves when the job ends, or when it is time to answer without it. */
export async function waitForImport(deps: ImportDeps, job: ImportJob): Promise<void> {
  if (deps.answerAfter) return void (await Promise.race([job.done, deps.answerAfter()]));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([job.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, ANSWER_AFTER_MS); })]);
  clearTimeout(timer);
}

type ImportGroup = FactGroup & { item: Item };

/** The claim an import writes for one memory of the file. Throws when it cannot be written. */
export function claimOf(m: FileMemory, now: number): string {
    // A date in the future is not taken: the memory is dated now.
  const createdAt = m.created_at && Date.parse(m.created_at) <= now ? m.created_at : undefined;
  const metadata = {
    ...(m.metadata ?? {}),
    ...(m.import_source ? { import_source: m.import_source } : {}),
    ...(m.session_id ? { session_id: m.session_id } : {}),
  };
  return buildV1ClaimBlob({
    text: m.text,
    type: (m.type ?? 'claim') as MemoryTypeV1,
    source: (m.source ?? 'external') as MemorySource,
    createdAt,
    scope: m.scope as MemoryScope | undefined,
    volatility: m.volatility as MemoryVolatility | undefined,
    reasoning: m.reasoning,
    entities: m.entities,
    expiresAt: m.expires_at,
    importance: m.importance,
    confidence: m.confidence,
    pinStatus: m.pinned ? 'pinned' : undefined,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    agentName: m.agent_name,
  });
}

/** The record of one memory, with the same content as the file has. */
function record(deps: ImportDeps, item: Item, embedding: number[]): FactPayload {
  const m = item.memory;
  const blob = claimOf(m, (deps.now ?? Date.now)());
  return {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    owner: deps.owner,
    encryptedBlob: Buffer.from(encrypt(blob, deps.encryptionKey), 'base64').toString('hex'),
    blindIndices: deps.tagger.factTags(m.text, embedding, (m.entities ?? []).map((e) => e.name)),
    decayScore: liveDecayScore(),
    source: 'mcp_import',
    contentFp: deps.tagger.contentFp(m.text),
    agentId: 'mcp-server',
    encryptedEmbedding: deps.encryptEmbedding(embedding),
  };
}

/** How often the holder of the lock says that it is alive. */
const LOCK_RENEW_MS = 10 * 1000;
const LOCK_GONE_MS = 30 * 1000;

/** Whether the loaded model embeds at all: then the text was the problem. */
async function modelWorks(deps: ImportDeps): Promise<boolean> {
  try {
    await deps.embed('hello');
    return true;
  } catch {
    return false;
  }
}

/** Writes `items` until done or until something says to stop, one operation at a time. */
async function write(deps: ImportDeps, job: ImportJob, items: Item[], holdsLock: () => boolean): Promise<Written> {
  const pause = async (ms: number): Promise<void> => {
    job.waiting = true;
    await pauseJob(deps, job, ms);
    job.waiting = false;
  };
  const stopAsked = (): boolean => {
    if (deps.closed?.()) job.stop ??= 'closed';
    return job.stop !== undefined;
  };
  const sitOutBusy = async (seconds: number): Promise<void> => {
    let left = Math.min(Math.max(seconds * 1000, SHORTEST_BUSY_WAIT_MS), LONGEST_BUSY_WAIT_MS);
    job.goesOnAt = (deps.now ?? Date.now)() + left;
    for (; left > 0 && !stopAsked(); left -= WAIT_STEP_MS) await pause(Math.min(WAIT_STEP_MS, left));
    job.goesOnAt = undefined;
  };
  /** What was saved during a wait is not stored a second time. */
  const readAgain = async (): Promise<void> => {
    let account: Awaited<ReturnType<ImportDeps['existing']>>;
    try {
      account = await deps.existing();
    } catch (err) {
      deps.log(`[import] could not read the account after the wait (${shortErrorMessage(err)})`);
      return;
    }
    const known = (list: StoredMemory[]): Known<{ form: Form }> => {
      const found = new Known<{ form: Form }>();
      for (const m of list) found.add({ form: formOf((t) => deps.core.normalizeText(t), m, (deps.now ?? Date.now)()) });
      return found;
    };
    const written = known(account.texts);
    const unsure = known(account.pending);
    const kept: Item[] = [];
    // `drop` puts the next copy of a left out memory back, to be looked at here too.
    for (let item = queue.shift(); item; item = queue.shift()) {
      const form = item.form as Form;
      const there = written.find(form);
      if (there.length > 0) {
        if (there.some((t) => !addsTo(form, t.form))) out.alreadyThere++;
        else out.otherDetails++;
        drop(item);
      } else if (unsure.find(form).length > 0) {
        out.notConfirmed++;
        drop(item);
      } else kept.push(item);
    }
    queue.push(...kept);
  };
  /** Sends in a row that a busy service did not confirm: two end the run. */
  let unsureInARow = 0;
  /** Answers in a row that the service is down: five end the run. A plain "busy" is not counted. */
  let downInARow = 0;
  const out: Written = {
    stored: 0, forgottenMeanwhile: 0, notStored: 0, cannotStore: 0, unconfirmed: 0, left: 0,
    forgotten: [], alreadyThere: 0, otherDetails: 0, notConfirmed: 0, promoted: [], leftOut: [],
  };
  const sends = job.sends ?? watchSends(deps.stateDir, deps.eoa, deps.log);
  const queue = [...items];
  /** A first copy that is left out: the next one is looked at on its own. */
  const drop = (item: Item): void => {
    const copies = item.copies?.splice(0) ?? [];
    for (let next = copies.shift(); next; next = copies.shift()) {
      if (next.own) {
        out.leftOut.push(next);
        continue;
      }
      next.copies = copies.splice(0);
      out.promoted.push(next);
      queue.unshift(next);
    }
  };
  let maxBytes = IMPORT_BATCH_BYTES;
  let failures = 0;
  /** Single memories refused in a row: two mean it is not the memory. */
  let refusals = 0;
  while (queue.length > 0 && !stopAsked()) {
    const prepared: Array<{ item: Item; fact: FactPayload; payload: Buffer; embedding: number[] }> = [];
    let bytes = 0;
    let noModel: unknown;
    while (queue.length > 0 && prepared.length < MAX_BATCH_CALLS) {
      const item = queue.shift() as Item;
      if (item.alone && prepared.length > 0) {
        queue.unshift(item);
        break;
      }
      // Not inside the try below: a model that does not load says nothing about the memory.
      try {
        item.embedding ??= await deps.embed(item.memory.text);
      } catch (err) {
        if (await modelWorks(deps)) {
          out.cannotStore++;
          drop(item);
          deps.log(`[import] the model did not take a memory (${shortErrorMessage(err)})`);
          continue;
        }
        deps.log(`[import] the search model did not load (${shortErrorMessage(err)})`);
        noModel = err;
        queue.unshift(item);
        break;
      }
      try {
        const fact = record(deps, item, item.embedding);
        const payload = encodeRecordKeyed(fact);
        if (prepared.length > 0 && bytes + payload.length > maxBytes) {
          queue.unshift(item);
          break;
        }
        prepared.push({ item, fact, payload, embedding: item.embedding });
        bytes += payload.length;
        if (item.alone) break;
      } catch (err) {
        out.cannotStore++;
        drop(item);
        deps.log(`[import] could not prepare a memory (${shortErrorMessage(err)})`);
      }
    }

    // Every check is made here: nothing waits between them and the send.
    const giveBack = (): void => void queue.unshift(...prepared.map((p) => p.item));
    if (stopAsked()) {
      giveBack();
      break;
    }
    const entries = deps.forgotten.entries();
    const cannotGoOn = !holdsLock() ? 'lock_lost' : sends.others() ? 'other_sending'
      : deps.forgottenCannotRead() ? 'list_unreadable' : undefined;
    if (cannotGoOn) {
      out.stopped = cannotGoOn;
      giveBack();
      break;
    }
    const meanwhile = deps.writtenMeanwhile?.() ?? { stored: [], pending: [] };
    const known = (list: StoredMemory[]): Known<{ form: Form }> => {
      const found = new Known<{ form: Form }>();
      for (const m of list) found.add({ form: formOf((t) => deps.core.normalizeText(t), m, (deps.now ?? Date.now)()) });
      return found;
    };
    const written = known(meanwhile.stored);
    const unsure = known(meanwhile.pending);
    const records: FactPayload[] = [];
    const payloads: Buffer[] = [];
    const groups: ImportGroup[] = [];
    for (const { item, fact, payload, embedding } of prepared) {
      const form = item.form as Form;
      const there = written.find(form);
      if (there.length > 0) {
        if (there.some((t) => !addsTo(form, t.form))) out.alreadyThere++;
        else out.otherDetails++;
        drop(item);
      } else if (unsure.find(form).length > 0) {
        out.notConfirmed++;
        drop(item);
      }
      // Requests to forget were left out at the start: what is found here is forgotten.
      else if (forgetCheck(deps.guard, item.memory, embedding, entries) !== null) {
        out.forgotten.push(item);
        drop(item);
      }
      else {
        const start = payloads.length;
        payloads.push(payload);
        records.push(fact);
        groups.push({
          item,
          factId: fact.id,
          text: item.memory.text,
          embedding,
          reasoning: item.memory.reasoning,
          start,
          end: start + 1,
        });
      }
    }
    // Certainly not stored: these can be tried again.
    let again: Item[] = [];
    let error: unknown;
    let reverted = false;
    const unconfirmedBefore = out.unconfirmed;
    try {
      const sent = await sendFactGroups({
        core: deps.guard,
        list: deps.forgotten,
        groups,
        maxBytes,
        payloadCount: payloads.length,
        size: (i) => payloads[i].length,
        tooLarge: (g) => {
          out.cannotStore++;
          drop(g.item);
        },
        isBlocked: deps.isBlocked,
        dropped: (g) => {
          out.forgottenMeanwhile++;
          drop(g.item);
        },
        stored: (g) => {
          refusals = 0;
          g.item.outcome = 'stored';
          job.stored++;
          out.stored++;
        },
        // Noted before and after: the process can be killed while it waits.
        send: async (keep, blocked) => {
          const note = (): void => sends.note((deps.now ?? Date.now)());
          note();
          // Directly before the send. Nothing left: it is not an unconfirmed write.
          if (sends.others()) throw Object.assign(new Error('Another import is sending.'), { userOpNotSent: true });
          // And while it goes on: a send can take minutes.
          const again = setInterval(note, NOTE_EVERY_MS);
          try {
            return await deps.send(records.filter((_r, i) => keep(i)), payloads.filter((_p, i) => keep(i)),
              blocked);
          } finally {
            clearInterval(again);
            note();
          }
        },
      });
      if (sent) {
        const report = reportBatches({
          out: sent,
          meta: () => ({ action: 'created' }),
          index: (g) => g.item.n,
          notWritten: () => {},
        });
        out.unconfirmed += report.failed?.unconfirmed ?? 0;
        for (const r of report.results) {
          const g = groups.find((x) => x.item.n === r.index);
          if (g && !r.success) g.item.outcome = r.status === 'not_stored' ? 'not_stored' : 'unconfirmed';
        }
        if (report.failed) {
          const byPlace = new Map(groups.map((g) => [g.item.n, g.item]));
          again = report.results.flatMap((r) => (r.status === 'not_stored' ? [byPlace.get(r.index as number) as Item] : []));
          reverted = sent.error === undefined;
          error = sent.error ?? new Error('The write failed on-chain.');
        }
      }
    } catch (err) {
      // Nothing of this chunk left the machine.
      again = groups.map((g) => g.item);
      error = err;
    }
    // Another program began to send: what did not leave goes back, and the run stops above.
    if (error !== undefined && sends.others() && again.length > 0) {
      queue.unshift(...again);
      continue;
    }
    // A failed send is answered first; the model is tried again with what is left.
    if (noModel !== undefined && error === undefined) {
      // Nothing more is tried: what is left counts as not stored.
      out.notStored += again.length + queue.length;
      for (const item of [...again, ...queue]) item.outcome = 'not_stored';
      queue.length = 0;
      out.stopped = 'model_not_loaded';
      out.error = noModel;
      break;
    }
    if (error === undefined) {
      failures = 0;
      unsureInARow = 0;
      downInARow = 0;
      continue;
    }
    deps.log(`[import] a batch failed (${shortErrorMessage(error)})`);
    out.error = error;
    const refusal = refusalIn(error);
    // A larger batch that was certainly not stored: the usual size for the rest of the run.
    const notStored = reverted || submitOutcome(error) === 'refused';
    if (bytes > MAX_BATCH_BYTES && notStored && !busyIn(error)) maxBytes = MAX_BATCH_BYTES;
    // A write the service cannot take: one by one, so that only the bad one stays out.
    if (refusal instanceof WriteRejected) {
      if (again.length > 1) {
        for (const item of again) item.alone = true;
        queue.unshift(...again);
      } else {
        out.notStored += again.length;
        again.forEach(drop);
        if (++refusals >= 2) out.stopped = 'refused';
      }
      if (out.stopped) break;
      continue;
    }
    queue.unshift(...again);
    if (refusal instanceof ClientTooOld) {
      out.stopped = 'client_unsupported';
    } else if (isQuotaExceededError(error)) {
      out.stopped = 'quota_exceeded';
    } else if (busyIn(error)) {
      if (out.unconfirmed > unconfirmedBefore && ++unsureInARow >= 2) out.stopped = 'unconfirmed';
      else if (busyMayHaveArrived(error) && ++downInARow >= 5) out.stopped = 'unavailable';
      else if (queue.length > 0) {
        await sitOutBusy(busyIn(error)!.retryAfterS);
        if (!stopAsked()) await readAgain();
      }
    } else if (++failures >= MAX_FAILURES) {
      out.stopped = 'failed';
    } else if (queue.length > 0) {
      await pause(failures * FAILURE_WAIT_MS);
    }
    if (out.stopped) break;
  }
  out.stopped ??= job.stop;
  out.left = queue.length;
  return out;
}
