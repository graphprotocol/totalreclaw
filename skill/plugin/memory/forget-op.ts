/**
 * The plugin's complete forget (#934, spec sections 4 and 4.5). `memory_forget`
 * and `tr forget` both call it; all I/O is injected. The sweep itself is the
 * MCP server's (`../forget/`).
 */

import { createRequire } from 'node:module';
import { removeDecisionRows } from '../contradiction/contradiction-sync.js';
import { withListState } from '../forget/ledger.js';
import { copiesForgotten, ForgottenList, mayForget, type GuardCore } from '../forget/guard.js';
import { RecentWrites, recordSubmittedPayloads, submitTracked, TOMBSTONE_BLOB_HEX } from '../forget/recent-writes.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { SignInFailed } from '../billing/relay-login.js';
import { completeForget, createSerial, type SweepCore, type SweepCrypto, type VaultRow } from '../forget/sweep.js';
import { pinConfirmations } from './pin-confirm.js';
import { forgetNotFoundResponse, RelayReadBlocked } from '../forget/shims.js';
import { ownPayloadId } from '../subgraph/fact-ids.js';
import { PROTOBUF_VERSION_V4, type FactPayload } from '../subgraph/subgraph-store.js';

export interface ForgetOpDeps {
  /** Smart Account address. */
  owner: string;
  core: SweepCore;
  crypto: SweepCrypto;
  /** One page of active rows after `afterId`, ordered by id. Throws on any error. */
  readPage(afterId: string | null, size: number): Promise<VaultRow[]>;
  /** The row by payload id, active or not; `null` when there is none. Throws on any error. */
  lookup(id: string): Promise<{ isActive?: boolean; encryptedBlob?: string | null } | null>;
  /** One atomic UserOp. */
  submit(payloads: FactPayload[]): Promise<{ success: boolean; txHash: string }>;
  isQuotaError(error: unknown): boolean;
  /** How many entries saving has taken off the full forgotten list so far. */
  listDropped?(): number;
  /** The list to use instead of the process's own. */
  list?: ForgottenList;
  /** False when a forgotten fact is not on disk: the forget is then not complete. */
  listSaved?(): boolean;
  /** An older list was set aside. */
  listPartly?(): boolean;
  log?(line: string): void;
}

export type ForgetResult = Record<string, any>;

/** As the MCP server writes them, but under the plugin's own name. */
const named = (p: FactPayload): FactPayload => ({
  ...p,
  source: p.decayScore === 0 ? 'tombstone' : 'openclaw-plugin-forget',
  agentId: 'openclaw-plugin',
  ...(p.decayScore === 0 ? {} : { version: PROTOBUF_VERSION_V4 }),
});

/** What this process wrote lately: the subgraph may not show it yet. */
export const recentWrites = new RecentWrites();

function listFor(lists: Map<string, ForgottenList>, owner: string): ForgottenList {
  const key = owner.toLowerCase();
  const list = lists.get(key) ?? new ForgottenList();
  lists.set(key, list);
  return list;
}

const guardCore = () => createRequire(import.meta.url)('@totalreclaw/core') as GuardCore;

const GONE = 'This memory was forgotten or replaced. Nothing was changed.';

/** Pin, unpin, retype and set_scope never copy a memory a forget is removing. */
export function guardCuration<D extends {
  owner: string;
  fetchFactById(id: string): Promise<unknown>;
  submitBatch(payloads: Buffer[], beforeSend?: () => void): Promise<unknown>;
  encryptBlob?(plaintext: string): string;
}>(deps: D, writes = recentWrites, saved: ForgottenList | null = null): D & { sending?(rows: FactPayload[]): void; checkOff?(): boolean } {
  let target = '';
  let copy = ''; // the text of the new row
  let rows: FactPayload[] = [];
  const encrypt = deps.encryptBlob;
  const check = () => {
    if (writes.isRemoving(deps.owner, target) || writes.isTombstoned(deps.owner, target)) throw new Error(GONE);
  };
  return {
    ...deps,
    // A forget must see the new row while it is sent, and the removal before the subgraph does.
    sending: (next: FactPayload[]) => { rows = next; },
    checkOff: () => !!(saved as { cannotRead?: boolean } | null)?.cannotRead,
    ...(encrypt
      ? { encryptBlob: (plaintext: string) => { copy = plaintext; return encrypt(plaintext); } }
      : {}),
    fetchFactById: async (id: string) => {
      target = id;
      check();
      return deps.fetchFactById(id);
    },
    submitBatch: async (payloads: Buffer[]) =>
      // Checked here and again right before the send.
      submitTracked({
        cache: writes,
        owner: deps.owner,
        replaces: target,
        records: rows.map((r) => (r.decayScore === 0 ? { ...r, encryptedBlob: TOMBSTONE_BLOB_HEX } : r)),
        outcome: submitOutcome,
        blocked: () => !!copy && copiesForgotten(guardCore(), copy, saved?.entries() ?? []),
        submit: (beforeSend) => deps.submitBatch(payloads, beforeSend) as Promise<{ success: boolean }>,
      }),
  };
}

/** The process's forgotten lists (one per account) and recent writes, with one forget at a time. */
export function createForgetOp(shared?: ForgottenList, writes = recentWrites) {
  const lists = new Map<string, ForgottenList>();
  const oneAtATime = createSerial();
  const listOf = (owner: string): ForgottenList => shared ?? listFor(lists, owner);

  /** The decision log keeps replaced memories: a forgotten one goes too (#1020). */
  const cleanLog = (deps: ForgetOpDeps, ids: string[], text?: string): number =>
    removeDecisionRows({
      ids,
      owner: deps.owner,
      text,
      open: (enc) => deps.crypto.decryptBlob(Buffer.from(enc, 'base64').toString('hex')),
      log: deps.log,
    }).unopened;

  async function run(deps: ForgetOpDeps, factId: string, confirmToken: unknown): Promise<ForgetResult> {
    const forgotten = deps.list ?? listOf(deps.owner);
    const notRemoved = (reason: string, retryAfter?: number | null): ForgetResult => ({
      deleted: false,
      complete: false,
      fact_id: factId,
      reason,
      user_note: deps.core.forgetUserNote(false, reason),
      ...(retryAfter !== undefined && retryAfter !== null ? { retry_after: retryAfter } : {}),
    });
    let found: Awaited<ReturnType<ForgetOpDeps['lookup']>>;
    try {
      // A fact saved seconds ago may not be in the subgraph yet.
      found = (await deps.lookup(factId)) ?? writes.get(deps.owner, factId);
    } catch (err) {
      if (err instanceof SignInFailed) return { ...notRemoved('reads_unavailable', err.retryAfterS), user_note: err.message };
      return notRemoved('reads_unavailable', err instanceof RelayReadBlocked ? err.retryAfterS : null);
    }
    const lookup = !found ? 'missing' : found.isActive === false ? 'inactive' : 'exists';
    if (lookup !== 'exists' && !mayForget(lookup, forgotten, factId)) {
      // A replaced memory is not active, but the decision log still has it.
      // A missing one is left alone: it may only not be indexed yet.
      if (lookup === 'inactive') cleanLog(deps, [factId]);
      return JSON.parse(forgetNotFoundResponse(factId, lookup as 'missing' | 'inactive').content[0].text) as ForgetResult;
    }
    const droppedBefore = deps.listDropped?.() ?? 0;
    const result = await completeForget(
      {
        owner: deps.owner,
        core: deps.core,
        list: forgotten,
        crypto: deps.crypto,
        readPage: deps.readPage,
        recentRows: () => writes.entriesFor(deps.owner),
        isRemoved: (id) => writes.hides(deps.owner, id),
        removedElsewhere: async (id) => {
          const gone = (await deps.lookup(id))?.isActive === false;
          if (gone) writes.recordTombstone(deps.owner, id);
          return gone;
        },
        submit: async (payloads) => {
          const batch = payloads.map(named);
          const notes = batch
            .filter((p) => p.encryptedBlob === TOMBSTONE_BLOB_HEX)
            .map((p) => writes.noteRemoval(deps.owner, p.id));
          // A refused removal leaves the rows: take the notes back.
          const unnote = () => notes.reverse().forEach((undo) => undo());
          let sent: Awaited<ReturnType<typeof deps.submit>>;
          try {
            sent = await deps.submit(batch);
          } catch (err) {
            if (submitOutcome(err) === 'refused') unnote();
            throw err;
          }
          if (!sent.success) unnote();
          recordSubmittedPayloads(writes, deps.owner, batch, sent);
          return sent;
        },
        pendingRows: () => writes.pendingFor(deps.owner),
        block: (ids) => writes.blockUnsent(deps.owner, ids),
        markRemoving: (ids) => writes.markRemoving(deps.owner, ids),
        submitOutcome,
        isQuotaError: deps.isQuotaError,
        log: deps.log,
      },
      { id: factId, active: lookup === 'exists', encryptedBlob: found?.encryptedBlob, confirmToken },
    );
    if ('response' in result) return JSON.parse(result.response.content[0].text) as ForgetResult;
    const listed = forgotten.get(factId);
    const unopened = cleanLog(
      deps,
      [...(result.deleted || listed ? [factId] : []), ...result.also_removed],
      listed?.text,
    );
    if (unopened > 0) deps.log?.(`${unopened} decision log rows could not be opened and stay`);
    const { tombstonedTarget: _, ...report } = result;
    // First: it saves what is waiting, which can take entries off the full list.
    const saved = !deps.listSaved || deps.listSaved();
    const shown = withListState(
      report,
      { saved, dropped: (deps.listDropped?.() ?? 0) - droppedBefore, partly: deps.listPartly?.() ?? false },
      (gone) => deps.core.forgetUserNote(gone, 'ledger'),
    );
    const log = unopened > 0 ? { decision_log_rows_not_opened: unopened } : {};
    return { fact_id: factId, ...shown, ...log };
  }

  return function forget(
    deps: ForgetOpDeps, rawId: string, confirmToken?: unknown,
    // Read before the first await: another sender may write during the reads.
    speaker: string | null = pinConfirmations.currentSpeaker,
  ): Promise<ForgetResult> {
    const earlier = pinConfirmations.speakerOf(confirmToken);
    const asker = earlier === undefined ? speaker : earlier;
    let factId: string;
    try {
      factId = ownPayloadId(deps.owner, rawId);
    } catch {
      return Promise.resolve({ deleted: false, error: "That is not one of this account's memory ids." });
    }
    return oneAtATime(async () => {
      // Set when this forget starts, not while it waits for another one.
      const release = writes.markRemoving(deps.owner, [factId]);
      try {
        const result = await run(deps, factId, confirmToken);
        if (result.confirmation_required) pinConfirmations.bind(result.confirm_token, asker);
        return result;
      } finally {
        release();
      }
    });
  };
}
