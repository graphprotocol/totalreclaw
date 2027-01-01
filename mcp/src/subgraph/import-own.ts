/**
 * `totalreclaw_import` on the managed service: read a TotalReclaw export file
 * back into the account. Core reads the file and holds the plan rule.
 *
 * The first call writes nothing: it says what the file holds and gives a
 * token. A call with that token writes. Text the account already has is
 * skipped, so running the same file again goes on where the last run stopped.
 * A forgotten memory is never imported; a sensitive one only when the user
 * names it.
 * No memory text is logged.
 */
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ForgottenList, GuardCore } from '../forget/guard.js';
import { memoryDecision } from '../pii-check.js';
import { ClientTooOld, refusalIn, signInRefusalIn } from './refused.js';
import { shortErrorMessage } from '../tools/write-errors.js';
import {
  currentImport,
  dropImport,
  otherTexts,
  forgetCheck,
  claimOf,
  pauseJob,
  stopImport,
  startImport,
  waitForImport,
  type ImportJob,
  type Written,
} from './import-run.js';
import { lastSend, VISIBLE_AFTER_MS, watchSends } from './import-last-send.js';
import { addsTo, formOf, Known, type Form, type StoredMemory } from './import-same.js';
import type { FactPayload } from './protobuf.js';
import type { MemoryEntityV1 } from '../v1-types.js';

/** One memory as core's `readExportFile` gives it. */
export interface FileMemory {
  id?: string;
  text: string;
  /** Absent when the file does not say it. */
  type?: string;
  importance?: number;
  created_at?: string;
  source?: string;
  scope?: string;
  volatility?: string;
  reasoning?: string;
  entities?: MemoryEntityV1[];
  pinned?: boolean;
  import_source?: string;
  session_id?: string;
  agent_name?: string;
  confidence?: number;
  expires_at?: string;
  metadata?: Record<string, unknown>;
  /** The whole record of a memory in an old format. It is not imported. */
  stored?: unknown;
}

interface ReadFile {
  file?: string;
  memories: FileMemory[];
  rejected: number;
  unreadable_at_export: number;
  incomplete: 'yes' | 'no' | 'unknown';
  /** Per field, how many values the reader could not read. */
  left_out?: Record<string, number>;
  error?: string;
}

export interface Plan {
  tier?: string;
  limit?: number;
  used?: number;
}

export interface ImportDeps {
  core: {
    readExportFile(content: string): string;
    ownExportGate(managed: boolean, tier?: string, limit?: number, used?: number, wanted?: number): string;
    normalizeText(text: string): string;
  };
  guard: GuardCore;
  owner: string;
  /** The account's signing address: it names the files of this computer. */
  eoa: string;
  /** A billing answer read now, or null when there is none. */
  plan(): Promise<Plan | null>;
  /** Every memory of the account. Throws when they cannot all be asked for. */
  /** `pending`: texts of writes that may or may not have landed. */
  existing(): Promise<{
    texts: StoredMemory[];
    pending: StoredMemory[];
    unreadable: number;
    /** More changed during the read than could be read again. */
    changed?: boolean;
  }>;
  embed(text: string): Promise<number[]>;
  forgotten: ForgottenList;
  /** Texts this process wrote lately, so that one saved during a run is not stored twice. */
  writtenMeanwhile?(): { stored: StoredMemory[]; pending: StoredMemory[] };
  /** True when the forgotten list cannot be read: nothing is imported then. */
  forgottenCannotRead(): boolean;
  isBlocked(factId: string): boolean;
  tagger: {
    factTags(text: string, embedding?: number[], entityNames?: string[]): string[];
    contentFp(text: string): string;
  };
  encryptionKey: Buffer;
  encryptEmbedding(embedding: number[]): string;
  send(
    records: FactPayload[],
    payloads: Buffer[],
    blocked: () => boolean,
  ): Promise<{ success: boolean; txHash: string }>;
  log(line: string): void;
  now?: () => number;
  /** The folder of the server's own files: nothing in it is read but its exports. */
  stateDir: string;
  /** For tests: the waits of the import, and when a call answers without it. */
  sleep?(ms: number): Promise<void>;
  answerAfter?(): Promise<void>;
  /** True when the app has closed the connection. */
  closed?(): boolean;
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TOKEN_TTL_MS = 30 * 60 * 1000;
/** A yes for left-out memories cannot come faster than this, as for `remember`. */
const YES_MIN_AGE_MS = 5 * 1000;
/** A preview that takes longer gives up: hosts stop waiting. */
export const TIME_BUDGET_MS = 40 * 1000;
const LISTED = 20;

const ENTITY_TYPES = new Set(['person', 'project', 'tool', 'company', 'concept', 'place']);

/** Leaves out the entities the store would refuse, and counts them: one must not cost the memory. */
function withGoodEntities(memories: FileMemory[]): number {
  let dropped = 0;
  for (const m of memories) {
    if (!m.entities) continue;
    const good = m.entities.filter((e) => e.name.trim() !== '' && ENTITY_TYPES.has(e.type));
    dropped += m.entities.length - good.length;
    // A role that is not text costs the role only.
    for (const e of good) if (typeof e.role !== 'string') delete e.role;
    m.entities = good.length > 0 ? good : undefined;
  }
  return dropped;
}

const listUnreadable = (stateDir: string, soFar: string): string =>
  `The list of forgotten memories cannot be read, so an import could bring back what you forgot. ${soFar} ` +
  `To repair: update this server, and check that your user can read the forget-ledger files in ${stateDir}. ` +
  'A file there ending in .unreadable-... is a damaged list: what is only in it cannot be checked, so move it out ' +
  'of that folder only if you accept that.';

const ERRORS: Record<string, string> = {
  not_json: 'The file is not JSON. Import needs the JSON file that export writes; the Markdown one cannot be read back.',
  not_a_totalreclaw_export: 'This is not a TotalReclaw export file. Only TotalReclaw exports can be imported here.',
  newer_version: 'This export was written by a newer version of TotalReclaw. Update this server, then import it.',
  too_large: 'The file is over 50 MB, too large to import.',
  too_many_entries: 'The file has more than 200,000 entries, too many to import.',
};

const PLAN_REFUSALS: Record<string, string> = {
  tier_unknown: 'Your plan could not be checked, so nothing was imported. Try again later.',
  limit_unknown: "Your plan's monthly limit could not be checked, so nothing was imported. Try again later.",
  limit_reached: 'This month\'s limit of your plan is used up, so nothing was imported. Run the import again after it resets.',
};

interface Token {
  digest: string;
  issuedAt: number;
}
const tokens = new Map<string, Token>();
/** Binds a token to one account and one file; it never leaves this process. */
const tokenKey = randomBytes(32);

/** For tests, and when the account changes. */
export function clearImportTokens(): void {
  tokens.clear();
  dropImport();
}

export interface ImportResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const answer = (body: Record<string, unknown>, isError = false): ImportResult => ({
  content: [{ type: 'text', text: JSON.stringify({ ...body, mode: 'subgraph' }) }],
  ...(isError ? { isError: true } : {}),
});

const refuse = (error: string, message: string): ImportResult =>
  answer({ success: false, imported: 0, error, message }, true);

const real = (at: string): string => {
  try {
    return fs.realpathSync.native(at);
  } catch {
    return path.resolve(at);
  }
};

/**
 * The server's own files hold keys and state: of its folders only an export in
 * `<state_dir>/exports` is read. `file` has its links resolved.
 */
function mayRead(file: string, stateDir: string): boolean {
  if (path.dirname(file) === path.join(real(stateDir), 'exports')) {
    return /^totalreclaw-.*\.json$/.test(path.basename(file));
  }
  return [stateDir, path.join(os.homedir(), '.totalreclaw')].every((dir) => {
    const to = path.relative(real(dir), file);
    return to === '..' || to.startsWith(`..${path.sep}`) || path.isAbsolute(to);
  });
}

function readContent(args: Record<string, unknown>, stateDir: string): string | ImportResult {
  const given = typeof args.path === 'string' ? args.path : '';
  if (!given) return refuse('invalid_input', 'Give the path of the export file.');
  try {
    const file = fs.realpathSync.native(given);
    if (!mayRead(file, stateDir)) {
      return refuse('file_not_allowed', 'This file is in the TotalReclaw folder. Only the exports saved there can be imported.');
    }
    const stat = fs.statSync(file);
    if (!stat.isFile()) return refuse('file_not_read', 'That path is not a file.');
    if (stat.size > MAX_FILE_BYTES) return refuse('too_large', ERRORS.too_large);
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return refuse('file_not_read', code === 'ENOENT' ? 'There is no file at that path.' : 'The file could not be read.');
  }
}

export interface Item {
  /** 1-based place in the file: how the user names it. */
  n: number;
  memory: FileMemory;
  embedding?: number[];
  /** Sent without others: an operation it was in was refused for good. */
  alone?: boolean;
  /** What makes it the same as another memory. */
  form?: Form;
  /** Why it is not written, whatever its copies do. */
  own?: 'expired' | 'cannot_store' | 'forgotten' | 'request' | 'sensitive';
  category?: string;
  /** Later memories of the file that are the same: written only if this one is left out. */
  copies?: Item[];
  outcome?: 'stored' | 'not_stored' | 'unconfirmed';
}

interface Sorted {
  toStore: Item[];
  alreadyThere: number;
  /** Written earlier with no answer: may or may not be in the account. */
  notConfirmed: number;
  repeatedInFile: number;
  /** Already there, but the file says more: pin, scope, reason or expiry. */
  otherDetails: number;
  forgotten: Item[];
  /** Read as a request to forget something: never written. */
  requests: number;
  sensitive: Array<Item & { category: string }>;
  expired: number;
  /** Too large, or not a valid memory. */
  cannotStore: number;
}

/** Sends of another program that are waited for, at most. */
const WAIT_ROUNDS = 3;

const places = (value: unknown): Set<number> =>
  new Set(Array.isArray(value) ? value.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);

/**
 * Which memories of the file are to be written, and why the others are not.
 * Word rules only, so that it answers fast; the check by meaning is made in
 * {@link write}. Null when even that took too long.
 */
async function sort(
  deps: ImportDeps,
  memories: FileMemory[],
  existing: { texts: StoredMemory[]; pending: StoredMemory[] },
  yesSensitive: Set<number>,
  /** How long it may take; a run in the background has no caller waiting. */
  budget = TIME_BUDGET_MS,
): Promise<Sorted | null> {
  const out: Sorted = {
    toStore: [], alreadyThere: 0, notConfirmed: 0, repeatedInFile: 0, otherDetails: 0,
    forgotten: [], requests: 0, sensitive: [], expired: 0, cannotStore: 0,
  };
  // Without the vectors: core reads the whole list for every text, and these rules use words only.
  const entries = deps.forgotten.entries().map(({ embedding: _unused, ...entry }) => entry);
  const clock = deps.now ?? Date.now;
  const now = clock();
  const normalize = (text: string): string => deps.core.normalizeText(text);
  const stored = (list: StoredMemory[]): Known<{ form: Form }> => {
    const known = new Known<{ form: Form }>();
    for (const m of list) known.add({ form: formOf(normalize, m, now) });
    return known;
  };
  const have = stored(existing.texts);
  const pending = stored(existing.pending);
  const planned = new Known<Item & { form: Form }>();

  /** The memory as it would be stored; as the file has it when it cannot be. */
  const formInFile = (m: FileMemory): Form => {
    let claim: { scope?: string; reasoning?: string; metadata?: unknown } = m;
    try {
      claim = JSON.parse(claimOf(m, now)) as typeof claim;
    } catch {
      // Too long or not valid: the write says so.
    }
    return formOf(
      normalize,
      {
        text: m.text,
        type: m.type,
        metadata: m.metadata,
        created_at: m.created_at,
        scope: claim.scope,
        pinned: m.pinned,
        reasoning: claim.reasoning,
        expires_at: m.expires_at,
      },
      now,
    );
  };
  // Too large to be stored: left out before the check for sensitive data, which reads every pair.
  const tooLarge = (m: FileMemory): boolean => {
    try {
      return Buffer.byteLength(claimOf(m, now)) > MAX_CLAIM_BYTES;
    } catch {
      return true;
    }
  };
  const ownStatus = (item: Item): void => {
    const m = item.memory;
    if (m.expires_at && Date.parse(m.expires_at) <= now) {
      item.own = 'expired';
      return;
    }
    if (tooLarge(m)) {
      item.own = 'cannot_store';
      return;
    }
    // Before anything of this memory can be shown to anyone.
    const pii = sensitivity(m);
    const refused = forgetCheck(deps.guard, m, null, entries);
    if (refused) item.own = refused;
    else if (pii.decision === 'block' && !yesSensitive.has(item.n)) {
      item.own = 'sensitive';
      item.category = String(pii.category);
    }
  };

  for (const [index, memory] of memories.entries()) {
    if (clock() - now >= budget) return null;
    const form = formInFile(memory);
    const item: Item & { form: Form } = { n: index + 1, memory, form };
    const there = have.find(form);
    if (there.length > 0) {
      if (there.some((t) => !addsTo(form, t.form))) out.alreadyThere++;
      else out.otherDetails++;
      continue;
    }
    // Not written again (it could be stored twice), and not counted as there.
    if (pending.find(form).length > 0) {
      out.notConfirmed++;
      continue;
    }
    ownStatus(item);
    const first = planned.find(form)[0];
    if (first) {
      // A copy that is left out itself gives no day.
      if (item.own && first.form.type === 'episode' && !first.form.day && form.day) {
        countLeftOut(out, item);
        continue;
      }
      // A copy without a type or an episode date takes them from a later one, or
      // the next import of the file would store that one too.
      if (!first.memory.type && memory.type) {
        // A summary brings what it holds besides its title, and only if the two
        // pass the checks as one memory: else it is left out, and hands over nothing.
        const metadata = memory.type === 'summary' ? (first.memory.metadata ?? memory.metadata) : first.memory.metadata;
        const whole = { ...first.memory, type: memory.type, ...(metadata ? { metadata } : {}) };
        if (memory.type === 'summary' && metadata) {
          const checked: Item = { n: item.n, memory: whole };
          if (!item.own) ownStatus(checked);
          const blocked = item.own ? item : checked;
          if (blocked.own) {
            countLeftOut(out, { ...item, own: blocked.own, category: blocked.category });
            continue;
          }
        }
        first.memory = whole;
        first.form.type = form.type;
        first.form.content ||= form.content;
      }
      if (first.form.type === 'episode' && !first.form.day && form.day) {
        first.memory = { ...first.memory, created_at: memory.created_at };
        first.form.day = form.day;
      }
      (first.copies ??= []).push(item);
      continue;
    }
    if (item.own) {
      countLeftOut(out, item);
      continue;
    }
    planned.add(item);
    out.toStore.push(item);
  }
  return out;
}

/** Counts a memory that is not written for a reason of its own. */
function countLeftOut(sorted: Sorted, item: Item): void {
  if (item.own === 'expired') sorted.expired++;
  else if (item.own === 'cannot_store') sorted.cannotStore++;
  else if (item.own === 'request') sorted.requests++;
  else if (item.own === 'forgotten') sorted.forgotten.push(item);
  else sorted.sensitive.push({ ...item, category: item.category as string });
}

/** Counts the copies of a memory that is stored, or will be. */
function countCopies(sorted: Sorted, first: Item): void {
  for (const copy of first.copies ?? []) {
    if (addsTo(copy.form as Form, first.form as Form)) sorted.otherDetails++;
    else sorted.repeatedInFile++;
  }
}

function counts(file: ReadFile, sorted: Sorted): Record<string, unknown> {
  const byType: Record<string, number> = {};
  for (const m of file.memories) byType[m.type ?? 'not_said'] = (byType[m.type ?? 'not_said'] ?? 0) + 1;
  return {
    in_file: file.memories.length + file.rejected,
    by_type: byType,
    // What the file claims about a memory's weight, for the user to see first.
    marked_as: {
      pinned: file.memories.filter((m) => m.pinned).length,
      directives: file.memories.filter((m) => m.type === 'directive').length,
      said_by_you: file.memories.filter((m) => m.source === 'user').length,
    },
    already_in_your_account: sorted.alreadyThere,
    not_confirmed: sorted.notConfirmed,
    repeated_in_file: sorted.repeatedInFile,
    other_details: sorted.otherDetails,
    expired: sorted.expired,
    cannot_be_stored: sorted.cannotStore,
    cannot_be_read: file.rejected,
    forgotten_left_out: sorted.forgotten.length,
    forget_wish_left_out: sorted.requests,
    sensitive_left_out: sorted.sensitive.length,
    // Never the text: it holds what the filter keeps out.
    ...(sorted.sensitive.length > 0
      ? {
          sensitive: sorted.sensitive.slice(0, LISTED).map((i) => ({ n: i.n, category: i.category })),
          ...(sorted.sensitive.length > LISTED
            ? { sensitive_shown: `${LISTED} of ${sorted.sensitive.length} shown` }
            : {}),
        }
      : {}),
  };
}

/** Metadata keys that hold ids and fixed codes: checked on their own, not read with the rest. */
const CODE_KEYS = ['subtype', 'source_message_ids'];
/** A larger memory cannot be stored (the plugin's limit). */
const MAX_CLAIM_BYTES = 110_000;

/** The check for sensitive data of one memory of the file, shared with every other write. */
function sensitivity(m: FileMemory): ReturnType<typeof memoryDecision> {
  const metadata = { ...(m.metadata ?? {}) };
  const codes: unknown[] = [];
  // Every field of them is read, also inside an object.
  for (const key of CODE_KEYS) {
    if (key in metadata) codes.push(...Object.values(otherTexts({ text: '', metadata: { [key]: metadata[key] } })));
    delete metadata[key];
  }
  const rest = memoryDecision({ text: m.text, reasoning: m.reasoning, others: otherTexts({ ...m, metadata }) });
  if (rest.decision === 'block') return rest;
  return codes.map((code) => memoryDecision({ text: String(code) })).find((d) => d.decision === 'block') ?? rest;
}

function fileNotes(file: ReadFile, unreadableNow: number, badEntities: number): string[] {
  const notes: string[] = [];
  const old = file.memories.filter((m) => m.stored !== undefined).length;
  if (old > 0) {
    notes.push(
      `${old} memories are from an old format: their text, type, date, importance, names and pin are imported, other old fields are not.`,
    );
  }
  if (badEntities > 0) notes.push(`${badEntities} names of people, places or things cannot be stored and are left out.`);
  const untyped = file.memories.filter((m) => !m.type).length;
  if (file.incomplete === 'unknown') {
    const none = untyped === file.memories.length && !file.memories.some((m) => m.pinned);
    notes.push(
      `This file was made by an older version. It may not hold every memory${none ? ', and it has no types or pins' : ''}.`,
    );
  }
  if (untyped > 0) notes.push(`${untyped} memories have no type in the file and are imported as claims.`);
  const lost = Object.entries(file.left_out ?? {});
  if (lost.length > 0) {
    notes.push(`Some values could not be read and are not imported: ${lost.map(([f, n]) => `${f} (${n})`).join(', ')}.`);
  }
  if (file.incomplete === 'yes') notes.push('The export says it is incomplete: not every memory is in this file.');
  if (file.unreadable_at_export > 0) {
    notes.push(`${file.unreadable_at_export} memories could not be read when the file was exported and are not in it.`);
  }
  if (unreadableNow > 0) {
    notes.push(`${unreadableNow} memories in your account cannot be read, so copies of them are not detected.`);
  }
  return notes;
}

const refuseRunning = (job: ImportJob): ImportResult =>
  refuse(
    'import_running',
    `Another import is running (${job.stored} of ${job.total}). Only one at a time: wait for it, then import this file.`,
  );

function inAbout(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  return minutes <= 1 ? 'about a minute' : `about ${minutes} minutes`;
}

/** The answer while the import goes on. Its first words say that it has not ended. */
function progress(job: ImportJob, now: number): ImportResult {
  const left = job.total - job.stored;
  return answer({
    success: true,
    running: true,
    complete: false,
    finished: false,
    imported: job.stored,
    total: job.total,
    left,
    message:
      `NOT finished: ${left} of ${job.total} memories are still to be imported (${job.stored} imported so far). ` +
      'Keep the app open until it is done (closing the app stops it); if it stops, import the same file again: ' +
      'what is already there is not stored again. ' +
      (job.settling ? 'Waiting a moment until the last import is visible. ' : '') +
      (job.goesOnAt !== undefined
        ? `The service is busy: the import goes on by itself in ${inAbout(job.goesOnAt - now)}. `
        : job.waiting ? 'The service is busy or a send failed: it is waiting and will go on. ' : '') +
      'Do not tell the user it is done. Call totalreclaw_import with no arguments for progress, or with stop: true to stop it.',
  });
}

const STOPPED: Record<string, string> = {
  user: 'Stopped as you asked.',
  other_sending: 'Stopped: another program goes on sending an import. Wait for it, then import the same file again later.',
  quota_exceeded: "Stopped: this month's limit is reached.",
  failed: 'Stopped after 3 failed tries.',
  unconfirmed: 'Stopped: the service did not confirm the last writes. Try again later.',
  unavailable: 'Stopped: the service stayed unavailable. Try again later.',
  refused: 'The memory service refused the memories. Try again later.',
  lock_lost: 'Stopped: another program took over the import.',
};

/** What is left out on purpose: another run does not change it. */
function leftOut(
  file: ReadFile,
  sorted: Sorted,
  forgottenMeanwhile = 0,
): { total: number; reasons: string[] } {
  const parts: Array<[number, string]> = [
    [sorted.forgotten.length + forgottenMeanwhile, 'you had forgotten'],
    [sorted.otherDetails, 'already there with other details (pin, scope, reason or expiry)'],
    [sorted.requests, 'that read like a wish to forget something'],
    [sorted.sensitive.length, 'with sensitive data'],
    [sorted.expired, 'expired'],
    [file.rejected, 'that cannot be read from the file'],
    [sorted.cannotStore, 'too long or not a valid memory'],
  ];
  const some = parts.filter(([n]) => n > 0);
  return { total: some.reduce((sum, [n]) => sum + n, 0), reasons: some.map(([n, why]) => `${n} ${why}`) };
}

const KEEP = 'Keep the file and import it again.';

/** The last words of an answer: whether there is more to do, and what stays out. */
function closing(finished: boolean, out: { total: number; reasons: string[] }, forgot: boolean): string {
  const parts: string[] = [];
  if (!finished) parts.push(KEEP);
  else if (out.total > 0) {
    const were = out.total === 1 ? 'was' : 'were';
    parts.push(`Finished. ${out.total} ${were} left out: ${out.reasons.join(', ')}. Importing again does not change this.`);
  }
  if (forgot) parts.push('To store a forgotten one anyway, the user can tell you to remember it.');
  if (out.reasons.some((r) => r.includes('wish to forget'))) {
    parts.push('To keep what such a memory says, the user can tell you the fact itself to remember.');
  }
  return parts.map((p) => ` ${p}`).join('');
}

/** Stops the running import. No token: stopping is always allowed. */
async function stop(deps: ImportDeps): Promise<ImportResult> {
  // Every earlier yes ends: nothing starts again without a new preview.
  tokens.clear();
  const job = currentImport();
  if (!job || job.result) return answer({ success: true, running: false, message: 'No import is running.' });
  stopImport(job);
  await waitForImport(deps, job);
  return (
    job.result ??
    answer({
      success: true,
      running: true,
      finished: false,
      imported: job.stored,
      total: job.total,
      message:
        'Stopping: the batch that is being sent still finishes, nothing is sent after it. ' +
        'Keep the file and import it again to go on.',
    })
  );
}

export async function importOwnExport(deps: ImportDeps, args: Record<string, unknown>): Promise<ImportResult> {
  if (args.stop === true) return stop(deps);
  const given = typeof args.confirm_token === 'string' ? args.confirm_token : '';
  const yesSensitive = places(args.include_sensitive);
  const asksYes = yesSensitive.size > 0;
  const digestOf = (text: string): string =>
    createHmac('sha256', tokenKey).update(deps.owner).update('\0').update(text).digest('hex');

  const job = currentImport();
  if (job) {
    const noFile = !args.path;
    if (!job.result) {
      if (!noFile) {
        const other = readContent(args, deps.stateDir);
        if (typeof other !== 'string') return other;
        if (digestOf(other) !== job.digest) {
          return refuseRunning(job);
        }
      }
      return progress(job, (deps.now ?? Date.now)());
    }
    if (noFile || (given === job.token && !asksYes)) return job.result;
  }

  const content = readContent(args, deps.stateDir);
  if (typeof content !== 'string') return content;
  const file = JSON.parse(deps.core.readExportFile(content)) as ReadFile;
  if (file.error) return refuse(file.error, ERRORS[file.error] ?? 'The file cannot be imported.');
  if (deps.forgottenCannotRead()) {
    return refuse('forgotten_list_unreadable', listUnreadable(deps.stateDir, 'Nothing was imported.'));
  }
  const badEntities = withGoodEntities(file.memories);

  const now = deps.now ?? Date.now;
  const digest = digestOf(content);
  const token = tokens.get(given);
  const valid = !!token && token.digest === digest && now() - token.issuedAt < TOKEN_TTL_MS;
  if (valid && asksYes && now() - token.issuedAt < YES_MIN_AGE_MS) {
    return refuse('confirmation_too_soon', 'Show the user the memories that are left out and ask first, then call again.');
  }

  // A run reads the account again if what was sent before this read may not show in it.
  const readAt = now();
  const existing = await deps.existing();
  // Without a valid token nothing is left in by name: the preview lists it all.
  const atStart = await sort(deps, file.memories, existing, valid ? yesSensitive : new Set());
  if (!atStart) {
    return refuse('check_took_too_long', 'Checking this file takes too long. Nothing was imported. Split the file and import the parts.');
  }

  // A run that had to wait sorts again.
  let sorted: Sorted = atStart;

  const plan = await deps.plan();
  const gate = JSON.parse(
    deps.core.ownExportGate(true, plan?.tier, plan?.limit, plan?.used, sorted.toStore.length),
  ) as { allowed: boolean; reason: string; remaining?: number; fits?: number; over?: number };
  const issue = (): string => {
    const fresh = randomBytes(8).toString('hex');
    tokens.set(fresh, { digest, issuedAt: now() });
    while (tokens.size > 32) tokens.delete(tokens.keys().next().value as string);
    return fresh;
  };
  const monthly = (fits: number, over: number) => ({
    limit: plan?.limit,
    used: plan?.used,
    this_import_uses: fits,
    do_not_fit: over,
  });
  const notes = fileNotes(file, existing.unreadable, badEntities);
  const sentAt = lastSend(deps.stateDir, deps.eoa, now(), deps.log, true);
  if (sentAt !== undefined && sentAt + VISIBLE_AFTER_MS > readAt) {
    notes.push('Some memories of the last import may not be counted yet.');
  }
  if (existing.changed) {
    notes.push('Your memories changed while they were read, so a copy of one stored just now may not be detected.');
  }
  if (file.rejected > 0 && sorted.sensitive.length > 0) notes.push('The numbers n count the readable memories.');
  if (deps.forgotten.entries().length > 0) {
    notes.push(
      'Memories you forgot are checked by their words now. A last check by meaning runs during the import, so a few more may be left out then.',
    );
  }

  /** The counts before anything is written: the copies of what is planned count as repeated. */
  const planned = (): Record<string, unknown> => {
    const shown = { ...sorted };
    shown.toStore.forEach((first) => countCopies(shown, first));
    return counts(file, shown);
  };

  if (sorted.toStore.length === 0) {
    const gone = leftOut(file, sorted);
    const finished = sorted.notConfirmed === 0;
    return answer({
      success: true,
      complete: finished && gone.total === 0,
      finished,
      imported: 0,
      ...counts(file, sorted),
      ...(sorted.sensitive.length > 0 ? { confirm_token: issue() } : {}),
      notes,
      message: `There is nothing new to import from this file.${closing(finished, gone, sorted.forgotten.length > 0)}`,
    });
  }
  if (!gate.allowed) {
    return answer(
      {
        success: false,
        complete: false,
        finished: false,
        imported: 0,
        error: gate.reason,
        ...planned(),
        to_import: sorted.toStore.length,
        message: PLAN_REFUSALS[gate.reason] ?? 'Your plan does not allow this import.',
      },
      true,
    );
  }
  const fits = gate.fits ?? sorted.toStore.length;
  let over = sorted.toStore.length - fits;

  if (!valid) {
    return answer({
      success: true,
      preview: true,
      imported: 0,
      ...planned(),
      to_import: sorted.toStore.length,
      monthly: monthly(fits, over),
      notes,
      confirm_token: issue(),
      next_step:
        'Nothing was imported yet. Tell the user these numbers and ask. To import, call again with the same path and ' +
        'this confirm_token. To also store a sensitive memory, the user must name it: pass its n in include_sensitive. ' +
        'Forgotten memories are never imported: to store one anyway, the user can tell you to remember it.',
    });
  }

  // One start per yes and one import at a time: nothing waits between here and the job.
  const other = currentImport();
  if (other && !other.result) return other.digest === digest ? progress(other, now()) : refuseRunning(other);
  if (!tokens.has(given)) return refuse('confirmation_used', 'This yes was already used. Show the preview again and ask.');
  const finish = (written: Written): ImportResult => {
    sorted.forgotten.push(...written.forgotten);
    sorted.alreadyThere += written.alreadyThere;
    sorted.otherDetails += written.otherDetails;
    sorted.notConfirmed += written.notConfirmed;
    written.leftOut.forEach((item) => countLeftOut(sorted, item));
    // The copies of a memory share its fate.
    let left = written.left + over;
    let notStored = written.notStored;
    let unconfirmed = written.unconfirmed;
    for (const first of [...sorted.toStore, ...written.promoted]) {
      const copies = first.copies?.length ?? 0;
      if (first.outcome === 'stored') countCopies(sorted, first);
      else if (first.outcome === 'not_stored') notStored += copies;
      else if (first.outcome === 'unconfirmed') unconfirmed += copies;
      else left += copies;
    }
    const failed = notStored + unconfirmed;
    sorted.cannotStore += written.cannotStore;
    const gone = leftOut(file, sorted, written.forgottenMeanwhile);
    // Finished: nothing that another run could still store or confirm.
    const finished = left === 0 && failed === 0 && sorted.notConfirmed === 0;
    const complete = finished && gone.total === 0;
    const noModel = written.stopped === 'model_not_loaded';
    const noList = written.stopped === 'list_unreadable';
    // After several refusals the sentence of the stop says more than that of one memory.
    // A run that stopped for another reason says that one, not the refusal of an earlier memory.
    const named = written.stopped ? written.stopped === 'client_unsupported' : failed > 0;
    const refusal = named ? refusalIn(written.error) : undefined;
    const error = noModel
      ? 'model_not_loaded'
      : noList
        ? 'forgotten_list_unreadable'
      : refusal instanceof ClientTooOld
        ? 'client_unsupported'
        : refusal?.code;
    deps.log(`[import] stored ${written.stored}, left ${left}, failed ${failed}`);

    // What was sent may be stored: it is never counted as "not imported".
    const sure = left + notStored;
    const unsure = unconfirmed > 0 ? ` ${unconfirmed} were sent and are not confirmed: they may be stored.` : '';

    let message: string;
    if (noModel) {
      const what = written.stored === 0 ? 'nothing was imported' : `${sure} memories were not stored`;
      message =
        `The search model did not load, so ${what}. ` +
        `This is temporary: nothing is lost, keep the file and try again when the model has loaded.${unsure}`;
    } else if (noList) {
      message = listUnreadable(deps.stateDir, `${written.stored} are imported, ${sure} are not.`) + unsure;
    } else if (refusal) {
      // Say what the service said and no more.
      message = `${shortErrorMessage(refusal)} ${written.stored} are imported.${unsure}`;
    } else if (written.stopped) {
      // A sign-in that stood in the way says why, as the plugin does.
      const why = written.stopped === 'failed' ? signInRefusalIn(written.error) : undefined;
      message = `${why ?? STOPPED[written.stopped] ?? 'Stopped.'} ${written.stored} are imported, ${sure} are not.${unsure}`;
    } else if (failed > 0) {
      message = `Not finished: ${written.stored} are stored, ${failed} failed or are unconfirmed.`;
    } else if (over > 0) {
      message = `${written.stored} are stored. ${over} do not fit in this month's limit: run the same import after it resets.`;
    } else {
      message = `${written.stored} memories imported.`;
    }
    // The model sentence already says to keep the file.
    const last = closing(finished, gone, sorted.forgotten.length > 0);
    message += noModel ? last.replace(` ${KEEP}`, '') : last;

    return answer(
      {
        // Also with nothing stored: a finished import where everything was left out.
        success: written.stored > 0 || finished,
        complete,
        finished,
        ...(error ? { error } : {}),
        ...(written.stopped ? { stopped: written.stopped } : {}),
        imported: written.stored,
        not_stored: notStored,
        unconfirmed,
        forgotten_meanwhile: written.forgottenMeanwhile,
        not_yet_imported: left,
        ...counts(file, sorted),
        monthly: monthly(written.stored, over),
        notes,
        message,
      },
      written.stored === 0 && !finished && (failed > 0 || written.cannotStore > 0),
    );
  };
  /**
   * Under the lock: wait until what was sent last shows, then read the account
   * again, as often as another send came in between.
   */
  const settled = async (job: ImportJob): Promise<Item[]> => {
    let items = sorted!.toStore.slice(0, fits);
    let seenAt = readAt;
    let waited: number | undefined;
    let rounds = 0;
    while (!job.stop) {
      const at = lastSend(deps.stateDir, deps.eoa, now(), deps.log);
      if (at === undefined || at + VISIBLE_AFTER_MS <= seenAt) {
        job.sends = watchSends(deps.stateDir, deps.eoa, deps.log); // from here on, only this run may send
        break;
      }
      const behind = at + VISIBLE_AFTER_MS - now();
      if (behind > 0) {
        // Another program that goes on sending is not waited for forever.
        if (at !== waited && ++rounds > WAIT_ROUNDS) {
          job.stop ??= 'other_sending';
          break;
        }
        waited = at;
        job.settling = true;
        await pauseJob(deps, job, behind);
        job.settling = false;
        continue;
      }
      seenAt = now();
      const again = await sort(deps, file.memories, await deps.existing(), yesSensitive, Infinity);
      // Without a budget it always answers.
      sorted = again as Sorted;
      const room = JSON.parse(
        deps.core.ownExportGate(true, plan?.tier, plan?.limit, plan?.used, sorted.toStore.length),
      ) as { fits?: number; over?: number };
      over = room.over ?? 0;
      items = sorted.toStore.slice(0, room.fits ?? 0);
    }
    return items;
  };

  const started = startImport(deps, {
    digest,
    token: given,
    items: sorted.toStore.slice(0, fits),
    before: settled,
    finish,
    failed: (error) => {
      deps.log(`[import] failed (${shortErrorMessage(error)})`);
      return refuse(
        'import_failed',
        `The import failed: ${shortErrorMessage(error)}. Import the same file again; what is stored is skipped.`,
      );
    },
  });
  if (!started) {
    return refuse(
      'import_running',
      'Another program on this computer is importing, or one was stopped less than a minute ago. Wait, then import this file again.',
    );
  }
  // No yes given before this run starts anything after it.
  for (const [key, value] of tokens) if (value.digest === digest) tokens.delete(key);
  await waitForImport(deps, started);
  return started.result ?? progress(started, now());
}
