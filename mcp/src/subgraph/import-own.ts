/**
 * `totalreclaw_import` on the managed service: read a TotalReclaw export file
 * back into the account. Core reads the file and holds the plan rule.
 *
 * The first call writes nothing: it says what the file holds and gives a
 * token. A call with that token writes. Text the account already has is
 * skipped, so running the same file again goes on where the last run stopped.
 * Forgotten and sensitive memories are left out unless the user names them.
 * No memory text is logged.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildV1ClaimBlob } from '../claims-helper.js';
import { RECALL_DATA_NOTE, RECALL_DATA_SOURCE } from '../recall-format.js';
import { checkWrite, type ForgottenList, type GuardCore } from '../forget/guard.js';
import { sendFactGroups, reportBatches, type FactGroup } from '../forget/write-path.js';
import { memoryDecision } from '../pii-check.js';
import { isQuotaExceededError, shortErrorMessage } from '../tools/write-errors.js';
import { encrypt } from './crypto.js';
import { liveDecayScore } from './decay.js';
import { encodeRecordKeyed, type FactPayload } from './protobuf.js';
import type { MemoryScope, MemorySource, MemoryTypeV1, MemoryVolatility, MemoryEntityV1 } from '../v1-types.js';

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
  /** A billing answer read now, or null when there is none. */
  plan(): Promise<Plan | null>;
  /** Every memory of the account. Throws when they cannot all be asked for. */
  existing(): Promise<{ texts: string[]; unreadable: number }>;
  embed(text: string): Promise<number[]>;
  forgotten: ForgottenList;
  isBlocked(factId: string): boolean;
  tagger: {
    factTags(text: string, embedding?: number[]): string[];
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
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const TOKEN_TTL_MS = 30 * 60 * 1000;
/** A yes for left-out memories cannot come faster than this, as for `remember`. */
const YES_MIN_AGE_MS = 5 * 1000;
/** After this long, a call reports and asks to be called again: hosts stop waiting. */
export const TIME_BUDGET_MS = 40 * 1000;
/** Facts prepared before each send. */
const CHUNK = 8;
const LISTED = 20;
const PREVIEW_CHARS = 80;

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
}

export interface ImportResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const answer = (body: Record<string, unknown>, isError = false): ImportResult => ({
  content: [{
    type: 'text',
    // Memory text from a file is data, as recalled text is.
    text: JSON.stringify({
      ...('forgotten' in body ? { source: RECALL_DATA_SOURCE, note: RECALL_DATA_NOTE } : {}),
      ...body,
      mode: 'subgraph',
    }),
  }],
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
  if (!given) {
    if (typeof args.content === 'string' && args.content) return args.content;
    return refuse('invalid_input', 'Give the path of the export file.');
  }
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

/** Every free text of a memory that is stored with it. */
function otherTexts(m: FileMemory): Record<string, unknown> {
  const out: Record<string, unknown> = { agent_name: m.agent_name, session_id: m.session_id, import_source: m.import_source };
  for (const [i, e] of (m.entities ?? []).entries()) {
    out[`entity ${i + 1}`] = e.name;
    out[`entity ${i + 1} role`] = e.role;
  }
  const walk = (value: unknown, name: string): void => {
    if (typeof value === 'string') out[name] = value;
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) walk(inner, `${name}.${key}`);
    }
  };
  walk(m.metadata, 'metadata');
  return out;
}

interface Item {
  /** 1-based place in the file: how the user names it. */
  n: number;
  memory: FileMemory;
  embedding?: number[];
  /** Forgotten-list entries the user said yes to restating. */
  exemptIds?: Set<string>;
  releaseIds?: string[];
}

interface Sorted {
  toStore: Item[];
  alreadyThere: number;
  repeatedInFile: number;
  forgotten: Item[];
  sensitive: Array<Item & { category: string }>;
  expired: number;
}

const preview = (text: string): string =>
  text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}...` : text;

const places = (value: unknown): Set<number> =>
  new Set(Array.isArray(value) ? value.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);

/** Which memories of the file are to be written, and why the others are not. */
async function sort(
  deps: ImportDeps,
  memories: FileMemory[],
  have: Set<string>,
  yesForgotten: Set<number>,
  yesSensitive: Set<number>,
): Promise<Sorted> {
  const out: Sorted = { toStore: [], alreadyThere: 0, repeatedInFile: 0, forgotten: [], sensitive: [], expired: 0 };
  const seen = new Set<string>();
  const entries = deps.forgotten.entries();
  const now = (deps.now ?? Date.now)();
  for (const [index, memory] of memories.entries()) {
    const item: Item = { n: index + 1, memory };
    const key = deps.core.normalizeText(memory.text);
    if (have.has(key)) {
      out.alreadyThere++;
      continue;
    }
    if (seen.has(key)) {
      out.repeatedInFile++;
      continue;
    }
    seen.add(key);
    if (memory.expires_at && Date.parse(memory.expires_at) <= now) {
      out.expired++;
      continue;
    }
    if (entries.length > 0) {
      try {
        item.embedding = await deps.embed(memory.text);
      } catch {
        // The word rules still apply.
      }
      const free = Object.values({ reasoning: memory.reasoning, ...otherTexts(memory) }).filter(
        (t): t is string => typeof t === 'string' && t !== '',
      );
      const restates = (list: typeof entries): boolean =>
        checkWrite(deps.guard, memory.text, item.embedding ?? null, list) !== null ||
        free.some((t) => checkWrite(deps.guard, t, null, list) !== null);
      // The id of a file only leaves a memory out. It never releases an entry.
      const sameId = memory.id !== undefined && entries.some((e) => e.id === memory.id);
      const restated = restates(entries);
      if (sameId || restated) {
        if (!yesForgotten.has(item.n)) {
          out.forgotten.push(item);
          continue;
        }
        item.exemptIds = new Set(entries.map((e) => e.id));
        item.releaseIds = restated ? entries.filter((e) => restates([e])).map((e) => e.id) : [];
      }
    }
    const pii = memoryDecision({ text: memory.text, reasoning: memory.reasoning, others: otherTexts(memory) });
    if (pii.decision === 'block' && !yesSensitive.has(item.n)) {
      out.sensitive.push({ ...item, category: String(pii.category) });
      continue;
    }
    out.toStore.push(item);
  }
  return out;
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
    repeated_in_file: sorted.repeatedInFile,
    expired: sorted.expired,
    cannot_be_read: file.rejected,
    forgotten_left_out: sorted.forgotten.length,
    ...(sorted.forgotten.length > 0
      ? { forgotten: sorted.forgotten.slice(0, LISTED).map((i) => ({ n: i.n, text: preview(i.memory.text) })) }
      : {}),
    sensitive_left_out: sorted.sensitive.length,
    // Never the text: it holds what the filter keeps out.
    ...(sorted.sensitive.length > 0
      ? { sensitive: sorted.sensitive.slice(0, LISTED).map((i) => ({ n: i.n, category: i.category })) }
      : {}),
  };
}

function fileNotes(file: ReadFile, unreadableNow: number): string[] {
  const notes: string[] = [];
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
    blindIndices: deps.tagger.factTags(m.text, embedding),
    decayScore: liveDecayScore(),
    source: 'mcp_import',
    contentFp: deps.tagger.contentFp(m.text),
    agentId: 'mcp-server',
    encryptedEmbedding: deps.encryptEmbedding(embedding),
  };
}

interface Written {
  stored: number;
  forgottenMeanwhile: number;
  notStored: number;
  unconfirmed: number;
  /** Not tried in this call. */
  left: number;
  error?: unknown;
}

/** Writes `items` in order until done, a failure, or the time is up. */
async function write(deps: ImportDeps, items: Item[]): Promise<Written> {
  const now = deps.now ?? Date.now;
  const started = now();
  const out: Written = { stored: 0, forgottenMeanwhile: 0, notStored: 0, unconfirmed: 0, left: 0 };
  let next = 0;
  while (next < items.length) {
    if (next > 0 && now() - started >= TIME_BUDGET_MS) break;
    const chunk = items.slice(next, next + CHUNK);
    next += chunk.length;
    const records: FactPayload[] = [];
    const payloads: Buffer[] = [];
    const groups: ImportGroup[] = [];
    for (const item of chunk) {
      try {
        const embedding = item.embedding ?? (await deps.embed(item.memory.text));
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
          exemptIds: item.exemptIds,
          releaseIds: item.releaseIds,
          start,
          end: start + 1,
        });
      } catch (err) {
        out.notStored++;
        deps.log(`[import] could not prepare a memory (${shortErrorMessage(err)})`);
      }
    }
    try {
      const sent = await sendFactGroups({
        core: deps.guard,
        list: deps.forgotten,
        groups,
        payloadCount: payloads.length,
        size: (i) => payloads[i].length,
        tooLarge: () => void out.notStored++,
        isBlocked: deps.isBlocked,
        dropped: () => void out.forgottenMeanwhile++,
        stored: () => {},
        send: (keep, blocked) =>
          deps.send(records.filter((_r, i) => keep(i)), payloads.filter((_p, i) => keep(i)), blocked),
      });
      if (!sent) continue;
      const report = reportBatches({
        out: sent,
        meta: () => ({ action: 'created' }),
        index: (g) => g.item.n,
        notWritten: () => {},
      });
      for (const r of report.results) if (r.success) out.stored++;
      out.notStored += report.failed?.notStored ?? 0;
      out.unconfirmed += report.failed?.unconfirmed ?? 0;
      if (report.failed) {
        out.error = sent.error ?? new Error('The write failed on-chain.');
        break;
      }
    } catch (err) {
      // Nothing of this chunk left the machine.
      out.notStored += groups.length;
      out.error = err;
      break;
    }
  }
  out.left = items.length - next;
  return out;
}

export async function importOwnExport(deps: ImportDeps, args: Record<string, unknown>): Promise<ImportResult> {
  const content = readContent(args, deps.stateDir);
  if (typeof content !== 'string') return content;
  const file = JSON.parse(deps.core.readExportFile(content)) as ReadFile;
  if (file.error) return refuse(file.error, ERRORS[file.error] ?? 'The file cannot be imported.');

  const now = deps.now ?? Date.now;
  const digest = createHmac('sha256', tokenKey).update(deps.owner).update('\0').update(content).digest('hex');
  const given = typeof args.confirm_token === 'string' ? args.confirm_token : '';
  const token = tokens.get(given);
  const valid = !!token && token.digest === digest && now() - token.issuedAt < TOKEN_TTL_MS;
  const yesForgotten = places(args.include_forgotten);
  const yesSensitive = places(args.include_sensitive);
  const asksYes = yesForgotten.size + yesSensitive.size > 0;
  if (valid && asksYes && now() - token.issuedAt < YES_MIN_AGE_MS) {
    return refuse('confirmation_too_soon', 'Show the user the memories that are left out and ask first, then call again.');
  }

  const existing = await deps.existing();
  const have = new Set(existing.texts.map((t) => deps.core.normalizeText(t)));
  // Without a valid token nothing is left in by name: the preview lists it all.
  const sorted = await sort(
    deps,
    file.memories,
    have,
    valid ? yesForgotten : new Set(),
    valid ? yesSensitive : new Set(),
  );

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
  const notes = fileNotes(file, existing.unreadable);

  if (sorted.toStore.length === 0) {
    return answer({
      success: true,
      complete: true,
      imported: 0,
      ...counts(file, sorted),
      ...(sorted.forgotten.length + sorted.sensitive.length > 0 ? { confirm_token: issue() } : {}),
      notes,
      message: 'There is nothing new to import from this file.',
    });
  }
  if (!gate.allowed) {
    return answer(
      {
        success: false,
        imported: 0,
        error: gate.reason,
        ...counts(file, sorted),
        to_import: sorted.toStore.length,
        message: PLAN_REFUSALS[gate.reason] ?? 'Your plan does not allow this import.',
      },
      true,
    );
  }
  const fits = gate.fits ?? sorted.toStore.length;
  const over = sorted.toStore.length - fits;

  if (!valid) {
    return answer({
      success: true,
      preview: true,
      imported: 0,
      ...counts(file, sorted),
      to_import: sorted.toStore.length,
      monthly: monthly(fits, over),
      notes,
      confirm_token: issue(),
      next_step:
        'Nothing was imported yet. Tell the user these numbers and ask. To import, call again with the same path and ' +
        'this confirm_token. To also store a memory that was left out, the user must name it: pass its n in ' +
        'include_forgotten or include_sensitive.',
    });
  }

  const written = await write(deps, sorted.toStore.slice(0, fits));
  const left = written.left + over;
  const failed = written.notStored + written.unconfirmed;
  const complete = left === 0 && failed === 0 && written.forgottenMeanwhile === 0;
  const quota = written.error !== undefined && isQuotaExceededError(written.error);
  if (written.error !== undefined) deps.log(`[import] stopped (${shortErrorMessage(written.error)})`);
  deps.log(`[import] stored ${written.stored}, left ${left}, failed ${failed}`);

  let message: string;
  if (quota) {
    message = `Stopped: this month's limit is reached. ${written.stored} are stored. Run the same import after the limit resets; it goes on from here.`;
  } else if (failed > 0) {
    message = `Not finished: ${written.stored} are stored, ${failed} failed or are unconfirmed. Run the same import again later; it skips what is stored.`;
  } else if (written.left > 0) {
    message = `${written.stored} stored so far. Call again now with the same path and the new confirm_token to go on.`;
  } else if (over > 0) {
    message = `${written.stored} are stored. ${over} do not fit in this month's limit: run the same import after it resets.`;
  } else {
    message = `${written.stored} memories imported.`;
  }

  return answer(
    {
      success: written.stored > 0,
      complete,
      imported: written.stored,
      not_stored: written.notStored,
      unconfirmed: written.unconfirmed,
      forgotten_meanwhile: written.forgottenMeanwhile,
      not_yet_imported: left,
      ...counts(file, sorted),
      monthly: monthly(written.stored, over),
      notes,
      ...(left > 0 || failed > 0 ? { confirm_token: issue() } : {}),
      message,
    },
    written.stored === 0 && failed > 0,
  );
}
