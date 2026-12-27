/**
 * The writing part of `totalreclaw_import`. It goes on after the tool has
 * answered, one job at a time, and lives in memory only: after a restart the
 * same file is imported again, and what is stored is skipped.
 */
import { randomUUID } from 'node:crypto';

import path from 'node:path';

import { captureLock } from '../capture/capture-state.js';
import { buildV1ClaimBlob } from '../claims-helper.js';
import { checkWrite } from '../forget/guard.js';
import { sendFactGroups, reportBatches, type FactGroup } from '../forget/write-path.js';
import { isQuotaExceededError, shortErrorMessage } from '../tools/write-errors.js';
import type { MemoryScope, MemorySource, MemoryTypeV1, MemoryVolatility } from '../v1-types.js';
import { encrypt } from './crypto.js';
import { liveDecayScore } from './decay.js';
import type { ImportDeps, ImportResult, Item } from './import-own.js';
import { encodeRecordKeyed, type FactPayload } from './protobuf.js';
import { ClientTooOld, WriteRejected, refusalIn } from './refused.js';
import { busyIn } from './relay-busy.js';

/** Memories prepared before each send, so that every UserOp is full. */
const CHUNK = 30;
/** After this long the tool answers, and the import goes on: hosts stop waiting. */
const ANSWER_AFTER_MS = 40 * 1000;
/** Failed batches in a row before it gives up, and the wait after the first. */
const MAX_FAILURES = 3;
const FAILURE_WAIT_MS = 10 * 1000;
/** A busy service (429) only makes it wait, this often and this long. */
const BUSY_WAIT_MS = 60 * 1000;
const MAX_BUSY_WAITS = 30;

export type StopReason = 'quota_exceeded' | 'client_unsupported' | 'busy' | 'failed' | 'account_changed' | 'closed' | 'model_not_loaded';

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

/** For tests, and when the account changes: nothing more is sent. */
export function dropImport(): void {
  if (current) current.stop = 'account_changed';
  current = null;
}

export function startImport(
  deps: ImportDeps,
  opts: {
    digest: string;
    token: string;
    items: Item[];
    finish: (written: Written) => ImportResult;
    failed: (error: unknown) => ImportResult;
  },
): ImportJob | null {
  // One import at a time on this computer, also from another program.
  const lock = captureLock(path.join(deps.stateDir, 'import.lock'));
  if (!lock.take()) return null;
  const renew = setInterval(lock.renew, LOCK_RENEW_MS);
  renew.unref();
  const job: ImportJob = { digest: opts.digest, token: opts.token, total: opts.items.length, stored: 0, done: Promise.resolve() };
  current = job;
  job.done = write(deps, job, opts.items)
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

/** The record of one memory, with the same content as the file has. */
function record(deps: ImportDeps, item: Item, embedding: number[]): FactPayload {
  const m = item.memory;
  // A date in the future is not taken: the memory is dated now.
  const createdAt = m.created_at && Date.parse(m.created_at) <= (deps.now ?? Date.now)() ? m.created_at : undefined;
  const metadata = {
    ...(m.metadata ?? {}),
    ...(m.import_source ? { import_source: m.import_source } : {}),
    ...(m.session_id ? { session_id: m.session_id } : {}),
  };
  const blob = buildV1ClaimBlob({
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

/** Whether the loaded model embeds at all: then the text was the problem. */
async function modelWorks(deps: ImportDeps): Promise<boolean> {
  try {
    await deps.embed('hello');
    return true;
  } catch {
    return false;
  }
}

/** Writes `items` until done or until something says to stop. */
async function write(deps: ImportDeps, job: ImportJob, items: Item[]): Promise<Written> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const out: Written = { stored: 0, forgottenMeanwhile: 0, notStored: 0, cannotStore: 0, unconfirmed: 0, left: 0, forgotten: [] };
  const queue = [...items];
  let failures = 0;
  let busyWaits = 0;
  while (queue.length > 0) {
    if (deps.closed?.()) job.stop ??= 'closed';
    if (job.stop) break;
    const records: FactPayload[] = [];
    const payloads: Buffer[] = [];
    const groups: ImportGroup[] = [];
    let noModel: unknown;
    const chunk = queue.splice(0, CHUNK);
    for (const [place, item] of chunk.entries()) {
      // Not inside the try below: a model that does not load says nothing about the memory.
      try {
        item.embedding ??= await deps.embed(item.memory.text);
      } catch (err) {
        if (await modelWorks(deps)) {
          out.cannotStore++;
          deps.log(`[import] the model did not take a memory (${shortErrorMessage(err)})`);
          continue;
        }
        deps.log(`[import] the search model did not load (${shortErrorMessage(err)})`);
        noModel = err;
        queue.unshift(...chunk.slice(place));
        break;
      }
      try {
        const embedding = item.embedding as number[];
        const entries = deps.forgotten.entries();
        // Read again on every try: the user may have forgotten it during a wait.
        if (entries.length > 0 && checkWrite(deps.guard, item.memory.text, embedding, entries) !== null) {
          out.forgotten.push(item);
          continue;
        }
        const fact = record(deps, item, embedding);
        const start = payloads.length;
        payloads.push(encodeRecordKeyed(fact));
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
      } catch (err) {
        out.cannotStore++;
        deps.log(`[import] could not prepare a memory (${shortErrorMessage(err)})`);
      }
    }
    // Certainly not stored: these can be tried again.
    let again: Item[] = [];
    let error: unknown;
    try {
      const sent = await sendFactGroups({
        core: deps.guard,
        list: deps.forgotten,
        groups,
        payloadCount: payloads.length,
        size: (i) => payloads[i].length,
        tooLarge: () => void out.cannotStore++,
        isBlocked: deps.isBlocked,
        dropped: () => void out.forgottenMeanwhile++,
        stored: () => {
          job.stored++;
          out.stored++;
        },
        send: (keep, blocked) =>
          deps.send(records.filter((_r, i) => keep(i)), payloads.filter((_p, i) => keep(i)), blocked),
      });
      if (sent) {
        const report = reportBatches({
          out: sent,
          meta: () => ({ action: 'created' }),
          index: (g) => g.item.n,
          notWritten: () => {},
        });
        out.unconfirmed += report.failed?.unconfirmed ?? 0;
        if (report.failed) {
          const byPlace = new Map(groups.map((g) => [g.item.n, g.item]));
          again = report.results.flatMap((r) => (r.status === 'not_stored' ? [byPlace.get(r.index as number) as Item] : []));
          error = sent.error ?? new Error('The write failed on-chain.');
        }
      }
    } catch (err) {
      // Nothing of this chunk left the machine.
      again = groups.map((g) => g.item);
      error = err;
    }
    // A failed send is answered first; the model is tried again with what is left.
    if (noModel !== undefined && error === undefined) {
      // Nothing more is tried: what is left counts as not stored.
      out.notStored += again.length + queue.length;
      queue.length = 0;
      out.stopped = 'model_not_loaded';
      out.error = noModel;
      break;
    }
    if (error === undefined) {
      failures = 0;
      busyWaits = 0;
      continue;
    }
    deps.log(`[import] a batch failed (${shortErrorMessage(error)})`);
    out.error = error;
    const refusal = refusalIn(error);
    // A write the service cannot take is not sent again.
    if (refusal instanceof WriteRejected) out.notStored += again.length;
    else queue.unshift(...again);
    if (refusal instanceof ClientTooOld) {
      out.stopped = 'client_unsupported';
    } else if (isQuotaExceededError(error)) {
      out.stopped = 'quota_exceeded';
    } else if (busyIn(error)) {
      if (++busyWaits > MAX_BUSY_WAITS) out.stopped = 'busy';
      else await sleep(BUSY_WAIT_MS);
    } else if (++failures >= MAX_FAILURES) {
      out.stopped = 'failed';
    } else if (queue.length > 0) {
      await sleep(failures * FAILURE_WAIT_MS);
    }
    if (out.stopped) break;
  }
  out.stopped ??= job.stop;
  out.left = queue.length;
  return out;
}
