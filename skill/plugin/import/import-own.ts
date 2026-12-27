/**
 * `openclaw totalreclaw import from totalreclaw`: read a TotalReclaw export
 * file back into the account. Core reads the file and holds the plan rule. The
 * MCP server and Hermes import the same files with the same rules and words.
 *
 * Nothing is written before a yes. Text the account already has is skipped, so
 * running the same file again goes on where the last run stopped. Forgotten
 * memories are left out; sensitive ones too, unless the user names them.
 * No memory text is logged. I/O is injected.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildV1ClaimBlob } from '../extraction/claims-helper.js';
import { isRefusedWrite } from '../billing/too-old.js';
import { checkWrite, mustDrop, type ForgottenList, type GuardCore } from '../forget/guard.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { memoryDecision } from '../forget/pii-check.js';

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
  entities?: Array<{ name: string; type: string; role?: string }>;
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
  memories: FileMemory[];
  rejected: number;
  unreadable_at_export: number;
  incomplete: 'yes' | 'no' | 'unknown';
  /** Per field, how many values the reader could not read. */
  left_out?: Record<string, number>;
  error?: string;
}

export interface OwnImportPlan {
  tier?: string | null;
  limit?: number;
  used?: number;
}

/** What the plugin's batch write answers. */
export interface SendResult {
  success: boolean;
  txHash?: string;
  errors?: string[];
  stored?: unknown[];
  unsure?: unknown[];
}

export interface NewRecord {
  id: string;
  timestamp: string;
  /** Plaintext of the inner record. */
  blob: string;
  text: string;
  entityNames: string[];
  embedding: number[];
}

export interface OwnImportDeps {
  core: {
    readExportFile(content: string): string;
    ownExportGate(managed: boolean, tier?: string | null, limit?: number, used?: number, wanted?: number): string;
    normalizeText(text: string): string;
  };
  guard: GuardCore;
  /** The folder of the plugin's own files: nothing in it is read but its exports. */
  stateDir: string;
  /** A billing answer read now, or null when there is none. */
  plan(): Promise<OwnImportPlan | null>;
  /** Every memory of the account. Throws when they cannot all be asked for. */
  existing(): Promise<{ texts: string[]; unreadable: number }>;
  embed(text: string): Promise<number[]>;
  embeddingModelId?: string;
  forgotten: ForgottenList & { readonly cannotRead?: boolean; readonly unreadable?: boolean };
  /** The bytes that are sent for one memory. */
  payload(record: NewRecord): Buffer;
  /** `beforeSend` runs right before each send and throws to stop it. */
  send(payloads: Buffer[], beforeSend: () => void): Promise<SendResult>;
  /** Why nothing can be saved now (too old, not reachable, limit), or undefined. */
  cannotSave(): string | undefined;
  /** One line while the import runs. */
  say(line: string): void;
  now?: () => number;
}

export interface OwnImportArgs {
  path: string;
  /** Entry numbers of sensitive memories the user said yes to. */
  includeSensitive?: number[];
  dryRun?: boolean;
  /** Puts the question to the user; absent when there is nobody to ask. */
  confirm?: (question: string) => Promise<boolean>;
  yes?: boolean;
}

export interface OwnImportResult extends Record<string, unknown> {
  success: boolean;
  message: string;
  notes?: string[];
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Memories prepared before each send; the write cuts by size on top of this. */
const CHUNK = 30;
const LISTED = 20;
const ENTITY_TYPES = new Set(['person', 'project', 'tool', 'company', 'concept', 'place']);
const KEEP = 'Keep the file and import it again.';
const REMEMBER = 'To store a forgotten one anyway, the user can tell the agent to remember it.';

const ERRORS: Record<string, string> = {
  not_json: 'The file is not JSON. Import needs the JSON file that export writes; the Markdown one cannot be read back.',
  not_a_totalreclaw_export: 'This is not a TotalReclaw export file. Only TotalReclaw exports can be imported here.',
  newer_version: 'This export was written by a newer version of TotalReclaw. Update this plugin, then import it.',
  too_large: 'The file is over 50 MB, too large to import.',
  too_many_entries: 'The file has more than 200,000 entries, too many to import.',
};

const PLAN_REFUSALS: Record<string, string> = {
  tier_unknown: 'Your plan could not be checked, so nothing was imported. Try again later.',
  limit_unknown: "Your plan's monthly limit could not be checked, so nothing was imported. Try again later.",
  limit_reached: "This month's limit of your plan is used up, so nothing was imported. Run the import again after it resets.",
};

const refuse = (error: string, message: string): OwnImportResult => ({ success: false, imported: 0, error, message });

const real = (at: string): string => {
  try {
    return fs.realpathSync.native(at);
  } catch {
    return path.resolve(at);
  }
};

/**
 * The plugin's own files hold keys and state: of its folders only an export in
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

function readContent(given: string, stateDir: string): string | OwnImportResult {
  if (!given) return refuse('invalid_input', 'Give the path of the export file with --file.');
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

/** Every free text of a memory that is stored with it. */
function otherTexts(m: FileMemory): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (name: string, value: unknown): void => {
    if ((typeof value === 'string' && value !== '') || typeof value === 'number') out[name] = String(value);
  };
  add('agent_name', m.agent_name);
  add('session_id', m.session_id);
  add('import_source', m.import_source);
  for (const [i, e] of (m.entities ?? []).entries()) {
    add(`entity ${i + 1}`, e.name);
    add(`entity ${i + 1} role`, e.role);
  }
  // Numbered, not named by path: two paths can spell the same name.
  let part = 0;
  const walk = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') add(`metadata ${++part}`, value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        add(`metadata ${++part}`, key);
        walk(inner);
      }
    }
  };
  walk(m.metadata);
  return out;
}

interface Item {
  /** 1-based place among the readable memories. */
  n: number;
  memory: FileMemory;
}

interface Sorted {
  toStore: Item[];
  alreadyThere: number;
  repeatedInFile: number;
  forgotten: number;
  sensitive: Array<Item & { category: string }>;
  expired: number;
}

/** Which memories of the file are to be written, and why the others are not. Word rules only. */
function sort(deps: OwnImportDeps, memories: FileMemory[], have: Set<string>, yesSensitive: Set<number>): Sorted {
  const out: Sorted = { toStore: [], alreadyThere: 0, repeatedInFile: 0, forgotten: 0, sensitive: [], expired: 0 };
  const seen = new Set<string>();
  // Without the vectors: core reads the whole list for every text, and these rules use words only.
  const entries = deps.forgotten.entries().map(({ embedding: _unused, ...entry }) => entry);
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
    const free = otherTexts(memory);
    if (entries.length > 0) {
      const texts = [memory.text, memory.reasoning, ...Object.values(free)].filter((t): t is string => !!t);
      // The id of a file only leaves a memory out. It never releases an entry.
      const sameId = memory.id !== undefined && entries.some((e) => e.id === memory.id);
      if (sameId || texts.some((t) => checkWrite(deps.guard, t, null, entries) !== null)) {
        out.forgotten++;
        continue;
      }
    }
    const pii = memoryDecision({ text: memory.text, reasoning: memory.reasoning, others: free });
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
    // A count only: never the text of what was forgotten.
    forgotten_left_out: sorted.forgotten,
    sensitive_left_out: sorted.sensitive.length,
    // Never the text: it holds what the filter keeps out.
    ...(sorted.sensitive.length > 0
      ? { sensitive: sorted.sensitive.slice(0, LISTED).map((i) => ({ n: i.n, category: i.category })) }
      : {}),
  };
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
  const cut = file.memories.filter((m) => (m.reasoning?.length ?? 0) > 256 || (m.entities?.length ?? 0) > 8).length;
  if (cut > 0) notes.push(`${cut} memories have a longer reason or more names than can be stored; the rest of those is left out.`);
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

/** "entry 4", "entries 4 and 9": the place in the file, or among the readable memories when some are not. */
function entryNumbers(file: ReadFile, items: Item[]): string {
  const [one, many] = file.rejected > 0 ? ['readable memory', 'readable memories'] : ['entry', 'entries'];
  const shown = items.slice(0, LISTED).map((i) => String(i.n));
  if (items.length === 1) return `${one} ${shown[0]}`;
  if (items.length > shown.length) return `${many} ${shown.join(', ')} and ${items.length - shown.length} more`;
  return `${many} ${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** What is left out on purpose: another run does not change it. */
function leftOut(file: ReadFile, sorted: Sorted, cannotStore = 0): { total: number; reasons: string[] } {
  const parts: Array<[number, string]> = [
    [sorted.forgotten, 'you forgot'],
    [sorted.sensitive.length, `with sensitive data (${entryNumbers(file, sorted.sensitive)})`],
    [sorted.expired, 'expired'],
    [file.rejected, 'that cannot be read'],
    [cannotStore, 'that cannot be stored (too long, or not a valid memory)'],
  ];
  const some = parts.filter(([n]) => n > 0);
  return { total: some.reduce((sum, [n]) => sum + n, 0), reasons: some.map(([n, why]) => `${n} ${why}`) };
}

/** The last words of an answer: whether there is more to do, and what stays out. */
function closing(finished: boolean, out: { total: number; reasons: string[] }, forgot: boolean): string {
  const parts: string[] = [];
  if (!finished) parts.push(KEEP);
  else if (out.total > 0) {
    parts.push(`Finished. ${out.total} ${out.total === 1 ? 'was' : 'were'} left out: ${out.reasons.join(', ')}. Importing again does not change this.`);
  }
  if (forgot) parts.push(REMEMBER);
  return parts.map((p) => ` ${p}`).join('');
}

/** The record of one memory, with the same content as the file has. */
function record(deps: OwnImportDeps, m: FileMemory, embedding: number[]): NewRecord {
  const now = (deps.now ?? Date.now)();
  // A date in the future is not taken: the memory is dated now.
  const createdAt = m.created_at && Date.parse(m.created_at) <= now ? m.created_at : undefined;
  const metadata = {
    ...(m.metadata ?? {}),
    ...(m.import_source ? { import_source: m.import_source } : {}),
    ...(m.session_id ? { session_id: m.session_id } : {}),
  };
  const id = randomUUID();
  const blob = buildV1ClaimBlob({
    id,
    text: m.text,
    type: (m.type ?? 'claim') as never,
    source: (m.source ?? 'external') as never,
    createdAt,
    scope: m.scope as never,
    volatility: m.volatility as never,
    reasoning: m.reasoning,
    entities: m.entities as never,
    expiresAt: m.expires_at,
    importance: m.importance,
    confidence: m.confidence,
    pinStatus: m.pinned ? 'pinned' : undefined,
    metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    agentName: m.agent_name,
    embeddingModelId: deps.embeddingModelId,
  });
  return {
    id,
    timestamp: new Date(now).toISOString(),
    blob,
    text: m.text,
    entityNames: (m.entities ?? []).map((e) => e.name),
    embedding,
  };
}

interface Written {
  stored: number;
  notStored: number;
  /** Sent with no answer: may or may not be in the account. */
  unconfirmed: number;
  /** Refused for what it holds: another run does not help. */
  cannotStore: number;
  /** Left out by the check by meaning. */
  forgotten: number;
  /** Not tried. */
  left: number;
  noModel?: boolean;
  /** Why the run stopped. */
  stopped?: string;
}

/** A forget was made while a send was prepared: check the group again. */
class ListChanged extends Error {}

/** Writes `items` in order until done or nothing more can be saved. */
async function write(deps: OwnImportDeps, items: Item[]): Promise<Written> {
  const out: Written = { stored: 0, notStored: 0, unconfirmed: 0, cannotStore: 0, forgotten: 0, left: 0 };
  let next = 0;
  let again = 0;
  while (next < items.length && !out.stopped) {
    out.stopped = deps.cannotSave();
    if (out.stopped) break;
    const chunk = items.slice(next, next + CHUNK);
    const payloads: Buffer[] = [];
    const entries = deps.forgotten.entries();
    const known = new Set(entries.map((e) => e.id));
    let forgotten = 0;
    let cannotStore = 0;
    let tried = 0;
    for (const item of chunk) {
      // Not inside the try below: a model that does not load says nothing about the memory.
      let embedding: number[];
      let reasonEmbedding: number[] | null = null;
      try {
        embedding = await deps.embed(item.memory.text);
        if (item.memory.reasoning && entries.some((e) => e.embedding)) {
          reasonEmbedding = await deps.embed(item.memory.reasoning);
        }
      } catch {
        // One text the model cannot take must not cost the others: ask it for another.
        if (await deps.embed('test').then(() => true, () => false)) {
          tried++;
          cannotStore++;
          continue;
        }
        out.noModel = true;
        break;
      }
      tried++;
      try {
        const reason = item.memory.reasoning;
        if (entries.length > 0 && (mustDrop(deps.guard, { text: item.memory.text, embedding }, entries)
          || (!!reason && checkWrite(deps.guard, reason, reasonEmbedding, entries) !== null))) {
          forgotten++;
          continue;
        }
        payloads.push(deps.payload(record(deps, item.memory, embedding)));
      } catch {
        cannotStore++;
      }
    }

    let sent = false;
    let result: SendResult | undefined;
    if (payloads.length > 0) {
      try {
        result = await deps.send(payloads, () => {
          if (deps.forgotten.entries().some((e) => !known.has(e.id))) throw new ListChanged();
          sent = true;
        });
      } catch (err) {
        if (err instanceof ListChanged && ++again <= 3) continue;
        const why = deps.cannotSave();
        if (isRefusedWrite(err) && !why) out.cannotStore += payloads.length;
        else if (sent && !isRefusedWrite(err) && submitOutcome(err) === 'unknown' && !why) {
          out.unconfirmed += payloads.length;
          out.stopped = 'The service did not confirm the last write.';
        } else {
          out.notStored += payloads.length;
          out.stopped = why ?? 'The last write failed.';
        }
      }
    }
    if (result) {
      if (result.success) out.stored += payloads.length;
      else {
        const stored = result.stored?.length ?? 0;
        const unsure = result.unsure?.length ?? (result.txHash || stored > 0 ? 0 : payloads.length);
        const rest = Math.max(0, payloads.length - stored - unsure);
        out.stored += stored;
        out.unconfirmed += unsure;
        const errors = result.errors ?? [];
        const why = deps.cannotSave();
        // Only refused for what they hold: the rest of the file goes on.
        if (!why && unsure === 0 && errors.length > 0 && errors.every((e) => isRefusedWrite(e))) out.cannotStore += rest;
        else {
          out.notStored += rest;
          out.stopped = why ?? 'The last write failed.';
        }
      }
    }
    out.forgotten += forgotten;
    out.cannotStore += cannotStore;
    next += tried;
    again = 0;
    if (out.noModel) break;
    deps.say(`${next} of ${items.length} memories done, ${out.stored} stored.`);
  }
  out.left = items.length - next;
  return out;
}

export async function importOwnExport(deps: OwnImportDeps, args: OwnImportArgs): Promise<OwnImportResult> {
  const content = readContent(args.path, deps.stateDir);
  if (typeof content !== 'string') return content;
  const file = JSON.parse(deps.core.readExportFile(content)) as ReadFile;
  if (file.error) return refuse(file.error, ERRORS[file.error] ?? 'The file cannot be imported.');
  // `unreadable` also covers a damaged list that was set aside earlier.
  if (deps.forgotten.cannotRead || deps.forgotten.unreadable) {
    return refuse(
      'forgotten_list_unreadable',
      'The list of forgotten memories cannot be read, so an import could bring back what you forgot. Nothing was ' +
        `imported. To repair: update this plugin, and check that your user can read the forget-ledger files in ${deps.stateDir}. ` +
        'A file there ending in .unreadable-... is a damaged list: what is only in it cannot be checked, so move it out ' +
        'of that folder only if you accept that.',
    );
  }
  const badEntities = withGoodEntities(file.memories);
  const existing = await deps.existing();
  const have = new Set(existing.texts.map((t) => deps.core.normalizeText(t)));
  const sorted = sort(deps, file.memories, have, new Set(args.includeSensitive ?? []));

  const plan = await deps.plan();
  const gate = JSON.parse(
    deps.core.ownExportGate(true, plan?.tier, plan?.limit, plan?.used, sorted.toStore.length),
  ) as { allowed: boolean; reason: string; fits?: number };
  const notes = fileNotes(file, existing.unreadable, badEntities);
  if (deps.forgotten.entries().length > 0) {
    notes.push(
      'Memories you forgot are checked by their words now. A last check by meaning runs during the import, so a few more may be left out then.',
    );
  }

  if (file.rejected > 0 && sorted.sensitive.length > 0) notes.push('The entry numbers count the readable memories.');

  if (sorted.toStore.length === 0) {
    const gone = leftOut(file, sorted);
    return {
      success: true,
      complete: gone.total === 0,
      finished: true,
      imported: 0,
      ...counts(file, sorted),
      notes,
      message: `There is nothing new to import from this file.${closing(true, gone, sorted.forgotten > 0)}`,
    };
  }
  if (!gate.allowed) {
    return {
      ...refuse(gate.reason, PLAN_REFUSALS[gate.reason] ?? 'Your plan does not allow this import.'),
      complete: false,
      finished: false,
      ...counts(file, sorted),
      to_import: sorted.toStore.length,
    };
  }
  const fits = gate.fits ?? sorted.toStore.length;
  const over = sorted.toStore.length - fits;
  const monthly = { limit: plan?.limit, used: plan?.used, this_import_uses: fits, do_not_fit: over };
  const preview = {
    success: true,
    preview: true,
    imported: 0,
    ...counts(file, sorted),
    to_import: sorted.toStore.length,
    monthly,
    notes,
  };
  const numbers =
    `${file.memories.length + file.rejected} memories in the file, ${sorted.alreadyThere} already in your account. ` +
    `To import: ${sorted.toStore.length}; this uses ${fits} of your monthly limit (${plan?.used} of ${plan?.limit} used)` +
    `${over > 0 ? `, ${over} do not fit` : ''}.`;
  if (args.dryRun || (!args.yes && !args.confirm)) {
    return {
      ...preview,
      message:
        `${numbers} Nothing was imported yet. After the user agrees, run the command again with --yes. ` +
        `To also store a sensitive memory, name its number with --include-sensitive.`,
    };
  }
  if (!args.yes && !(await args.confirm!([numbers, ...notes].join('\n')))) {
    return { ...preview, message: 'Nothing was imported.' };
  }

  const written = await write(deps, sorted.toStore.slice(0, fits));
  sorted.forgotten += written.forgotten;
  const left = written.left + over;
  const failed = written.notStored + written.unconfirmed;
  const gone = leftOut(file, sorted, written.cannotStore);
  // Finished: nothing that another run could still store or confirm.
  const finished = left === 0 && failed === 0;
  const complete = finished && gone.total === 0;

  let message: string;
  if (written.noModel) {
    message =
      `The search model did not load, so ${left} memories were not stored. ` +
      'Nothing is lost: keep the file and try again when the model has loaded.';
  } else if (written.stopped) {
    const unsure = written.unconfirmed > 0
      ? ` ${written.unconfirmed} are not confirmed: wait a few minutes before you import again.`
      : '';
    message = `Not finished: ${written.stored} are stored. ${written.stopped}${unsure}`;
  } else if (over > 0) {
    message = `${written.stored} are stored. ${over} do not fit in this month's limit: run the same import after it resets.`;
  } else {
    message = `${written.stored} memories imported.`;
  }
  // The model sentence already says to keep the file.
  const last = closing(finished, gone, sorted.forgotten > 0);
  message += written.noModel ? last.replace(` ${KEEP}`, '') : last;

  return {
    success: written.stored > 0 || (failed === 0 && written.cannotStore === 0 && !written.noModel),
    complete,
    finished,
    ...(written.noModel ? { error: 'model_not_loaded' } : {}),
    ...counts(file, sorted),
    imported: written.stored,
    not_stored: written.notStored,
    unconfirmed: written.unconfirmed,
    cannot_be_stored: written.cannotStore,
    not_yet_imported: left,
    monthly: { ...monthly, this_import_uses: written.stored },
    notes,
    message,
  };
}
