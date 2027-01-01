/**
 * `openclaw totalreclaw import from totalreclaw`: read a TotalReclaw export
 * file back into the account. Core reads the file and holds the plan rule. The
 * MCP server and Hermes import the same files with the same rules and words.
 *
 * Nothing is written before the user says yes at the question: there is no flag
 * that answers it. One import writes at a time. A memory the account already has is skipped, so
 * running the same file again goes on where the last run stopped. Forgotten
 * memories are left out; sensitive ones too, unless the user names them.
 * No memory text is logged. I/O is injected.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { toExportedFact } from '../cli/export-format.js';
import { buildV1ClaimBlob } from '../extraction/claims-helper.js';
import { isRefusedWrite } from '../billing/too-old.js';
import { checkWrite, mustDrop, type ForgottenList, type GuardCore } from '../forget/guard.js';
import { submitOutcome } from '../forget/submit-outcome.js';
import { memoryDecision, piiDecision } from '../forget/pii-check.js';
import { fieldsOf } from '../memory/sensitive.js';
import { lastSendFile, sentJustNow, waitForLastSend, watchSends } from './last-send.js';
import { SignInFailed } from '../billing/relay-login.js';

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
  /** Why nothing can be written, when that is so. */
  routingProblem?: string;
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
  /** Payloads refused for what they hold: sending them again cannot help. */
  refused?: unknown[];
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
  /** The account's address: names the file with the time of the last send. */
  eoa: string;
  sleep?: (ms: number) => Promise<void>;
  /** A billing answer read now, or null when there is none. */
  plan(): Promise<OwnImportPlan | null>;
  /** Every memory of the account. Throws when they cannot all be asked for. */
  /** `changed`: memories were saved or removed while they were read. */
  existing(): Promise<{ facts: Sameness[]; unreadable: number; changed?: boolean }>;
  embed(text: string): Promise<number[]>;
  embeddingModelId?: string;
  forgotten: ForgottenList & { readonly cannotRead?: boolean; readonly unreadable?: boolean };
  /** The bytes that are sent for one memory. */
  payload(record: NewRecord): Buffer;
  /**
   * `beforeSend` runs right before each send and throws to stop it; its
   * `repeat` runs before the same bytes are sent again after a wait.
   */
  send(payloads: Buffer[], beforeSend: (() => void) & { repeat: () => void }): Promise<SendResult>;
  /** The one import that may write now, or null when another one runs. */
  lock(): ImportLock | null;
  /** Why nothing can be saved now (too old, not reachable, limit), or undefined. */
  cannotSave(): string | undefined;
  /** One line while the import runs. */
  say(line: string): void;
  now?: () => number;
}

/** What the comparison of two memories reads. */
export interface Sameness {
  text: string;
  type?: string;
  pinned?: boolean;
  scope?: string;
  reasoning?: string;
  created_at?: string;
  expires_at?: string;
  metadata?: Record<string, unknown>;
}

export interface ImportLock {
  progress(): void;
  stillMine(): boolean;
  release(): void;
}

export interface OwnImportArgs {
  path: string;
  /** Entry numbers of sensitive memories the user said yes to. */
  includeSensitive?: number[];
  dryRun?: boolean;
  /** Puts a question to the user at a terminal; absent when there is nobody to ask. */
  confirm?: (question: string) => Promise<boolean>;
}

export interface OwnImportResult extends Record<string, unknown> {
  success: boolean;
  message: string;
  notes?: string[];
}

const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** As in the store: a memory whose record alone is larger is never sent. */
const MAX_RECORD_BYTES = 110_000;
/** Memories prepared before each send; the write cuts by size on top of this. */
const CHUNK = 30;
const LISTED = 20;
const ENTITY_TYPES = new Set(['person', 'project', 'tool', 'company', 'concept', 'place']);
const KEEP = 'Keep the file and import it again.';
const KEEP_AND_WAIT = 'Keep the file, wait a few minutes, and import it again.';
const REMEMBER = 'To store a forgotten one anyway, the user can tell the agent to remember it.';
const NOT_COUNTED_YET = 'Some memories of the last import may not be counted yet.';
const LIST_GONE = 'The list of forgotten memories cannot be read any more.';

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
  // Checked on their own, and left out of what is read together.
  const walkCode = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') add(`code ${++part}`, value);
    else if (value && typeof value === 'object') Object.values(value).forEach(walkCode);
  };
  const walk = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') add(`metadata ${++part}`, value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      for (const [key, inner] of Object.entries(value)) {
        add(`metadata key ${++part}`, key);
        if (!CODE_KEYS.has(key)) walk(inner);
        else walkCode(inner);
      }
    }
  };
  walk(m.metadata);
  return out;
}

/** Keys whose values are ids and fixed codes, not memory content. */
const CODE_KEYS = new Set(['subtype', 'session_id', 'source_message_ids', 'import_source']);

/** What is read together: names (the agent's too), details and their key names; no ids or codes. */
const content = (all: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(all).filter(([name]) => name === 'agent_name' || name.startsWith('entity ') || name.startsWith('metadata ')));

interface Item {
  /** 1-based place among the readable memories. */
  n: number;
  memory: FileMemory;
  shape: Shape;
  /** Later entries of the file with the same key: they wait for this one to be stored. */
  copies: Item[];
}

interface Sorted {
  toStore: Item[];
  alreadyThere: number;
  repeatedInFile: number;
  /** Of the account: the same key, and the file says more. */
  otherDetails: number;
  /** Read like a wish to forget something: never stored. */
  wishes: Item[];
  forgotten: number;
  sensitive: Array<Item & { category: string }>;
  /** Sensitive ones that the user named: they are in `toStore`. */
  namedSensitive: Item[];
  expired: number;
  /** Too large to store: left out before any other check reads them. */
  tooLarge: number;
  /** True when the entry is left out for what it holds, and counted here. */
  drop(item: Item): boolean;
}

/** A session summary keeps content here: its text can be only a title. */
const SUMMARY_KEYS = ['session_summary', 'key_outcomes', 'open_threads', 'lessons', 'files_affected', 'topics_discussed'];

const stable = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(stable).join(',')}]`
    : value && typeof value === 'object'
      ? `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`
      : JSON.stringify(value) ?? '';

/**
 * What decides "the same memory", one rule for the three clients. The same key
 * is the text and type; for a session summary also its content, for an episode
 * also the UTC day. The rest are details.
 */
interface Shape {
  text: string;
  /** Absent in a file without types: matches every type. */
  type?: string;
  /** Absent when the file has no date, or one in the future: matches every day. */
  day?: string;
  content: string;
  pinned: boolean;
  scope?: string;
  reasoning?: string;
  expires?: number;
}

function shape(deps: OwnImportDeps, m: Sameness, type: string | undefined, date: string | undefined): Shape {
  const at = date ? Date.parse(date) : NaN;
  return {
    text: deps.core.normalizeText(m.text),
    type,
    day: at <= (deps.now ?? Date.now)() ? new Date(at).toISOString().slice(0, 10) : undefined,
    content: SUMMARY_KEYS.map((k) => stable(m.metadata?.[k])).join('\u0000'),
    pinned: !!m.pinned,
    scope: m.scope && m.scope !== 'unspecified' ? m.scope : undefined,
    reasoning: m.reasoning || undefined,
    expires: m.expires_at ? Date.parse(m.expires_at) : undefined,
  };
}

/** A memory of the file is compared as the import would write it, not as the file spells it. */
function fileShape(deps: OwnImportDeps, m: FileMemory): Shape {
  let written: Sameness = m;
  try {
    const stored = toExportedFact('', record(deps, m, []).blob, '');
    if (typeof stored !== 'string') written = stored;
  } catch {
    // It cannot be written: compared as it is, and counted when the write fails.
  }
  return shape(deps, written, m.type, m.created_at);
}

function sameKey(a: Shape, b: Shape): boolean {
  const is = (type: string): boolean => a.type === type || b.type === type;
  return a.text === b.text
    && (a.type === undefined || b.type === undefined || a.type === b.type)
    // A memory without a type has no content to compare: it matches a summary by its text.
    && (a.type === undefined || b.type === undefined || a.type !== 'summary' || a.content === b.content)
    && (!is('episode') || a.day === undefined || b.day === undefined || a.day === b.day);
}

/** True when `copy` says nothing that `kept` does not have. */
const covers = (kept: Shape, copy: Shape): boolean =>
  (!copy.pinned || kept.pinned)
  && (copy.scope === undefined || copy.scope === kept.scope)
  && (copy.reasoning === undefined || copy.reasoning === kept.reasoning)
  && (copy.expires === undefined || copy.expires === kept.expires);

/** The category that keeps a memory out, or undefined. */
function sensitiveIn(memory: FileMemory): string | undefined {
  const free = otherTexts(memory);
  // The content is read together, as for our own writes: "PIN code" and "4821".
  const joined = content(free);
  const together = memoryDecision(fieldsOf({ text: memory.text, reasoning: memory.reasoning }, joined));
  if (together.decision === 'block') return String(together.category);
  // Ids and codes: each on its own.
  for (const [name, value] of Object.entries(free)) {
    const alone = name in joined ? undefined : piiDecision(value);
    if (alone?.decision === 'block') return String(alone.category);
  }
  return undefined;
}

function tooLarge(deps: OwnImportDeps, memory: FileMemory): boolean {
  try {
    return Buffer.byteLength(record(deps, memory, []).blob) > MAX_RECORD_BYTES;
  } catch {
    return false; // counted when the write fails
  }
}

/** Which memories of the file are to be written, and why the others are not. Word rules only. */
function sort(
  deps: OwnImportDeps, memories: FileMemory[], have: Map<string, Shape[]>, yesSensitive: Set<number>,
): Sorted {
  // Without the vectors: core reads the whole list for every text, and these rules use words only.
  const entries = deps.forgotten.entries().map(({ embedding: _unused, ...entry }) => entry);
  const now = (deps.now ?? Date.now)();
  const out: Sorted = {
    toStore: [], alreadyThere: 0, repeatedInFile: 0, otherDetails: 0, wishes: [], forgotten: 0, sensitive: [],
    namedSensitive: [], expired: 0, tooLarge: 0,
    drop(item) {
      const { memory } = item;
      if (memory.expires_at && Date.parse(memory.expires_at) <= now) {
        out.expired++;
        return true;
      }
      if (tooLarge(deps, memory)) {
        out.tooLarge++;
        return true;
      }
      const free = otherTexts(memory);
      const texts = [memory.text, memory.reasoning, ...Object.values(free)].filter((t): t is string => !!t);
      // Core answers `request` for a wish to forget, also with an empty list.
      const found = texts.map((t) => checkWrite(deps.guard, t, null, entries)?.decision);
      // The id of a file only leaves a memory out. It never releases an entry.
      const sameId = memory.id !== undefined && entries.some((e) => e.id === memory.id);
      if (sameId || found.some((d) => d !== undefined && d !== 'request')) {
        out.forgotten++;
        return true;
      }
      if (found.includes('request')) {
        out.wishes.push(item);
        return true;
      }
      const category = sensitiveIn(memory);
      if (category !== undefined) {
        if (!yesSensitive.has(item.n)) {
          out.sensitive.push({ ...item, category });
          return true;
        }
        out.namedSensitive.push(item);
      }
      return false;
    },
  };
  const kept = new Map<string, Item[]>();
  for (const [index, memory] of memories.entries()) {
    const item: Item = { n: index + 1, memory, shape: fileShape(deps, memory), copies: [] };
    const stored = have.get(item.shape.text)?.filter((s) => sameKey(s, item.shape)) ?? [];
    if (stored.length > 0) {
      if (stored.some((s) => covers(s, item.shape))) out.alreadyThere++;
      else out.otherDetails++;
      continue;
    }
    // A copy waits for its first entry: it is looked at only if that one is not stored.
    const same = kept.get(item.shape.text) ?? [];
    const first = same.find((k) => sameKey(k.shape, item.shape));
    if (first) {
      const taken = takeOver(first, item);
      if (taken) {
        // It passes every check before it gives anything.
        if (out.drop(item)) continue;
        // And what would be stored passes as a whole.
        const category = yesSensitive.has(first.n) || yesSensitive.has(item.n) ? undefined : sensitiveIn(taken.memory);
        if (category !== undefined) {
          out.sensitive.push({ ...item, category });
          continue;
        }
        Object.assign(first, taken);
      }
      first.copies.push(item);
      continue;
    }
    if (out.drop(item)) continue;
    kept.set(item.shape.text, [...same, item]);
    out.toStore.push(item);
  }
  return out;
}

/**
 * What a first entry without a type, or without a date, takes from a copy that
 * has it; undefined when the copy gives nothing.
 */
function takeOver(first: Item, copy: Item): Pick<Item, 'memory' | 'shape'> | undefined {
  let { memory, shape } = first;
  if (shape.type === undefined && copy.shape.type !== undefined) {
    // A summary's details come with its type.
    memory = { ...memory, type: copy.memory.type, metadata: copy.memory.metadata };
    shape = { ...shape, type: copy.shape.type, content: copy.shape.content };
  }
  if (shape.day === undefined && copy.shape.day !== undefined) {
    memory = { ...memory, created_at: copy.memory.created_at };
    shape = { ...shape, day: copy.shape.day };
  }
  return shape === first.shape ? undefined : { memory, shape };
}

/** The waiting copies of entries that will be stored, or are. */
function copyCounts(firsts: Item[]): { repeated: number; other: number } {
  const out = { repeated: 0, other: 0 };
  for (const first of firsts) {
    for (const copy of first.copies) {
      if (covers(first.shape, copy.shape)) out.repeated++;
      else out.other++;
    }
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
    other_details: sorted.otherDetails,
    forget_wish_left_out: sorted.wishes.length,
    expired: sorted.expired,
    cannot_be_stored: sorted.tooLarge,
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
    [sorted.wishes.length, sorted.wishes.length > 0 ? `that read like a wish to forget something (${entryNumbers(file, sorted.wishes)})` : ''],
    [sorted.otherDetails, 'already there, with other details'],
    [sorted.sensitive.length, `with sensitive data (${entryNumbers(file, sorted.sensitive)})`],
    [sorted.expired, 'expired'],
    [file.rejected, 'that cannot be read'],
    [sorted.tooLarge + cannotStore, 'that cannot be stored (too long, or not a valid memory)'],
  ];
  const some = parts.filter(([n]) => n > 0);
  return { total: some.reduce((sum, [n]) => sum + n, 0), reasons: some.map(([n, why]) => `${n} ${why}`) };
}

/** The last words of an answer: whether there is more to do, and what stays out. */
function closing(finished: boolean, out: { total: number; reasons: string[] }, forgot: boolean, wait = false): string {
  const parts: string[] = [];
  // What was just stored may not show yet: a run at once would store it twice.
  if (!finished) parts.push(wait ? KEEP_AND_WAIT : KEEP);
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
  /** Found in the account after a wait. */
  alreadyThere: number;
  otherDetails: number;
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
  /** Entries whose copies are still with them: sent or waiting. */
  firsts: Item[];
  /** Stored or sent without an answer. */
  done: Set<Item>;
  noModel?: boolean;
  /** Why the run stopped. */
  stopped?: string;
}

/** Why the check right before a send stopped it. */
type Halt = 'changed' | 'unreadable' | 'lock' | 'other';

/** True when the list of forgotten memories cannot be trusted now. */
const listUnreadable = (deps: OwnImportDeps): boolean => {
  deps.forgotten.entries();
  return !!(deps.forgotten.cannotRead || deps.forgotten.unreadable);
};

/** A busy service only makes the run wait, as long as it asks, within these bounds. */
const SHORTEST_BUSY_WAIT_MS = 60 * 1000;
const LONGEST_BUSY_WAIT_MS = 65 * 60 * 1000;
const BUSY_STEP_MS = 5 * 1000;

/** How long the busy answer behind `err` asks for, in seconds; undefined when it is no busy answer. */
function busyFor(err: unknown): number | undefined {
  for (let e = err, depth = 0; e instanceof Error && depth < 10; e = e.cause, depth++) {
    const s = (e as { busyForS?: unknown }).busyForS;
    if (typeof s === 'number') return s;
  }
  return undefined;
}

/** Writes `items` in order until done or nothing more can be saved. */
async function write(
  deps: OwnImportDeps, lock: ImportLock, items: Item[], drop: Sorted['drop'], sends: ReturnType<typeof watchSends>,
): Promise<Written> {
  const out: Written = {
    stored: 0, notStored: 0, unconfirmed: 0, cannotStore: 0, forgotten: 0, left: 0, firsts: [...items], done: new Set(),
    alreadyThere: 0, otherDetails: 0,
  };
  const queue = [...items];
  const lastSend = lastSendFile(deps.stateDir, deps.eoa);
  const note = (): void => sends.note((deps.now ?? Date.now)());
  // This entry will not be stored: its next copy that may be is tried in its place.
  const giveUp = (item: Item): void => {
    const copies = item.copies;
    item.copies = [];
    for (let next = copies.shift(); next; next = copies.shift()) {
      if (drop(next)) continue;
      next.copies = copies;
      queue.push(next);
      out.firsts.push(next);
      return;
    }
  };
  /** Waits in steps, so that the claim on the import stays alive. */
  const sitOutBusy = async (seconds: number): Promise<void> => {
    let left = Math.min(Math.max(seconds * 1000, SHORTEST_BUSY_WAIT_MS), LONGEST_BUSY_WAIT_MS);
    const minutes = Math.ceil(left / 60_000);
    deps.say(
      `The service is busy. ${out.stored} of ${items.length} memories are stored; the import goes on by itself in ` +
        `${minutes <= 1 ? 'about a minute' : `about ${minutes} minutes`}. Keep this terminal open. ` +
        'Ctrl-C stops it: run the same import again to go on.',
    );
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (; left > 0 && lock.stillMine(); left -= BUSY_STEP_MS) {
      lock.progress();
      await sleep(Math.min(BUSY_STEP_MS, left));
    }
  };
  /** What was saved during a wait is not stored a second time. */
  const readAgain = async (): Promise<void> => {
    const now = await inAccount(deps);
    if (now.refused) return;
    const needed = (item: Item): boolean => {
      const stored = now.have.get(item.shape.text)?.filter((s) => sameKey(s, item.shape)) ?? [];
      if (stored.length === 0) return true;
      if (stored.some((s) => covers(s, item.shape))) out.alreadyThere++;
      else out.otherDetails++;
      return false;
    };
    for (const item of queue.splice(0)) {
      if (needed(item)) {
        queue.push(item);
        continue;
      }
      out.firsts.splice(out.firsts.indexOf(item), 1);
      const copies = item.copies;
      item.copies = [];
      for (let next = copies.shift(); next; next = copies.shift()) {
        if (drop(next) || !needed(next)) continue;
        next.copies = copies;
        queue.push(next);
        out.firsts.push(next);
        break;
      }
    }
  };
  /** Sends in a row that got no confirmation from a busy service: two end the run. */
  let unsureInARow = 0;
  let again = 0;
  while (queue.length > 0 && !out.stopped) {
    out.stopped = deps.cannotSave() ?? (listUnreadable(deps) ? LIST_GONE : undefined);
    if (out.stopped) break;
    const entries = deps.forgotten.entries();
    const known = new Set(entries.map((e) => e.id));
    const chunk = queue.splice(0, CHUNK);
    const payloads: Buffer[] = [];
    const sending: Item[] = []; // the item of each payload
    let tried = 0;
    for (const item of chunk) {
      lock.progress();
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
          out.cannotStore++;
          giveUp(item);
          continue;
        }
        out.noModel = true;
        break;
      }
      tried++;
      try {
        const { reasoning } = item.memory;
        const others = [reasoning, ...Object.values(otherTexts(item.memory))].filter((t): t is string => !!t);
        if (entries.length > 0 && (mustDrop(deps.guard, { text: item.memory.text, embedding }, entries)
          || others.some((t) => checkWrite(deps.guard, t, t === reasoning ? reasonEmbedding : null, entries) !== null))) {
          out.forgotten++;
          giveUp(item);
          continue;
        }
        payloads.push(deps.payload(record(deps, item.memory, embedding)));
        sending.push(item);
      } catch {
        out.cannotStore++;
        giveUp(item);
      }
    }
    // What the model did not get to comes first next time.
    queue.unshift(...chunk.slice(tried));
    const landed = (buffers: ReadonlySet<unknown>): void => {
      sending.forEach((item, i) => { if (buffers.has(payloads[i])) out.done.add(item); });
    };

    let halt = undefined as Halt | undefined;
    const check = (): void => {
      if (listUnreadable(deps)) halt = 'unreadable';
      else if (deps.forgotten.entries().some((e) => !known.has(e.id))) halt = 'changed';
      else if (!lock.stillMine()) halt = 'lock';
      else {
        lock.progress();
        note(); // before this operation, and after the one before it
        // Read after the note too: another program may have written meanwhile.
        if (!sends.others()) return;
        halt = 'other';
      }
      // The store may wrap this error: `halt` says why, not its type.
      throw new Error('The import stopped this write before it was sent.');
    };
    let sent = false;
    let result: SendResult | undefined;
    let error: unknown;
    if (payloads.length > 0) {
      try {
        result = await deps.send(payloads, Object.assign(() => {
          check();
          sent = true;
        }, { repeat: check }));
      } catch (err) {
        const { stored, unsure, refused } = (err ?? {}) as Partial<SendResult>;
        // The store lists what happened to each: that counts like an answer.
        if (stored?.length || unsure?.length || refused?.length) {
          result = { success: false, stored, unsure, refused, errors: [err instanceof Error ? err.message : String(err)], cause: (err as Error).cause } as SendResult;
        } else error = err;
      }
    }
    if (sent) note();
    if (halt) {
      // Stopped by the check: what is not stored was not sent, except what the store says.
      const stored = new Set(result?.stored ?? []);
      const unsure = new Set(result?.unsure ?? []);
      out.stored += stored.size;
      out.unconfirmed += unsure.size;
      landed(new Set([...stored, ...unsure]));
      queue.unshift(...sending.filter((_item, i) => !stored.has(payloads[i]) && !unsure.has(payloads[i])));
      again = stored.size > 0 ? 0 : again + 1;
      if (halt === 'unreadable') out.stopped = LIST_GONE;
      else if (halt === 'lock') out.stopped = 'Another import took over.';
      else if (halt === 'other') {
        out.stopped = 'Another program is sending an import. Wait for it, then import the same file again later.';
      }
      else if (again > 3) out.stopped = 'Your list of forgotten memories keeps changing.';
      continue;
    }
    again = 0;
    if (error !== undefined) {
      const why = deps.cannotSave();
      const busy = busyFor(error);
      // Nothing of this part is stored or on its way: it is tried again later.
      if (busy !== undefined && !why && !(sent && submitOutcome(error) === 'unknown')) {
        queue.unshift(...sending);
        await sitOutBusy(busy);
        await readAgain();
        continue;
      }
      // One error for several memories does not say which one was refused.
      if (payloads.length === 1 && isRefusedWrite(error) && !why) {
        out.cannotStore += payloads.length;
        sending.forEach(giveUp);
      } else if (sent && !isRefusedWrite(error) && submitOutcome(error) === 'unknown' && !why) {
        out.unconfirmed += payloads.length;
        landed(new Set(payloads));
        out.stopped = 'The service did not confirm the last write.';
      } else {
        out.notStored += payloads.length;
        out.stopped = why ?? whyFailed(error);
      }
    } else if (result) {
      if (result.success) {
        unsureInARow = 0;
        out.stored += payloads.length;
        landed(new Set(payloads));
      } else {
        const stored = result.stored?.length ?? 0;
        const unsure = result.unsure?.length ?? (result.txHash || stored > 0 ? 0 : payloads.length);
        const why = deps.cannotSave();
        // While nothing can be saved, a refusal says nothing about the memory.
        const refused = new Set(why ? [] : result.refused ?? []);
        const rest = Math.max(0, payloads.length - stored - unsure - refused.size);
        out.stored += stored;
        out.unconfirmed += unsure;
        const went = new Set<unknown>([...(result.stored ?? []), ...(result.unsure ?? [])]);
        // No list and no transaction: all of it is unconfirmed.
        landed(unsure > 0 && went.size === 0 ? new Set(payloads) : went);
        // Refused for what they hold: the rest of the file goes on.
        out.cannotStore += refused.size;
        sending.forEach((item, i) => { if (refused.has(payloads[i])) giveUp(item); });
        const busy = busyFor((result as { cause?: unknown }).cause) ?? (result as { busyForS?: number }).busyForS;
        if (unsure > 0 && busy !== undefined) unsureInARow++;
        if (busy !== undefined && !why && (rest > 0 || unsure > 0) && unsureInARow < 2) {
          // What is not stored, not under way and not refused is tried again later.
          // What may have left is never sent again.
          if (!(unsure > 0 && went.size === 0)) {
            queue.unshift(...sending.filter((_item, i) => !went.has(payloads[i]) && !refused.has(payloads[i])));
          }
          if (queue.length > 0) {
            await sitOutBusy(busy);
            await readAgain();
          }
          continue;
        }
        if (rest > 0 || unsure > 0) {
          out.notStored += rest;
          out.stopped = why ?? (unsureInARow >= 2
            ? 'The service did not confirm the last writes.'
            : whyFailed((result as { cause?: unknown }).cause));
        }
      }
    }
    if (out.noModel) break;
    deps.say(`${items.length - queue.length} of ${items.length} memories done, ${out.stored} stored.`);
  }
  out.left = queue.length;
  return out;
}

/** A refused sign-in says why, also inside a batch's `cause`; anything else is only a failed write. */
function whyFailed(err: unknown): string {
  for (let e = err, depth = 0; e instanceof Error && depth < 10; e = e.cause, depth++) {
    if (e instanceof SignInFailed) return e.message;
  }
  return 'The last write failed.';
}

/** Every memory the account has, by what makes it the same; a refusal when they cannot be read. */
async function inAccount(
  deps: OwnImportDeps,
): Promise<{ have: Map<string, Shape[]>; unreadable: number; changed?: boolean; refused?: OwnImportResult }> {
  try {
    let existing = await deps.existing();
    // Changed while it was read: one more read, then only a note.
    if (existing.changed) existing = await deps.existing();
    const have = new Map<string, Shape[]>();
    for (const fact of existing.facts) {
      const s = shape(deps, fact, fact.type ?? 'claim', fact.created_at);
      have.set(s.text, [...(have.get(s.text) ?? []), s]);
    }
    return { have, unreadable: existing.unreadable, changed: existing.changed };
  } catch {
    return { have: new Map(), unreadable: 0, refused: refuse('memories_not_read', 'Your memories could not all be read, so nothing was imported. Try again later.') };
  }
}

const listRefusal = (deps: OwnImportDeps): OwnImportResult =>
  refuse(
    'forgotten_list_unreadable',
    'The list of forgotten memories cannot be read, so an import could bring back what you forgot. Nothing was ' +
      `imported. To repair: update this plugin, and check that your user can read the forget-ledger files in ${deps.stateDir}. ` +
      'A file there ending in .unreadable-... is a damaged list: what is only in it cannot be checked, so move it out ' +
      'of that folder only if you accept that.',
  );

/** What the plan allows for `wanted` memories, read now. */
async function allowance(deps: OwnImportDeps, wanted: number) {
  const plan = await deps.plan();
  const gate = JSON.parse(
    deps.core.ownExportGate(true, plan?.tier, plan?.limit, plan?.used, wanted),
  ) as { allowed: boolean; reason: string; fits?: number };
  return { plan, gate, fits: gate.fits ?? wanted };
}

/** What the user sees before the yes: what the file claims, and what stays out. */
function summary(file: ReadFile, sorted: Sorted, plan: OwnImportPlan | null, fits: number): string[] {
  const count = (test: (m: FileMemory) => boolean): number => file.memories.filter(test).length;
  const over = sorted.toStore.length - fits;
  const sensitive = sorted.sensitive.length > 0 ? ` (${entryNumbers(file, sorted.sensitive)})` : '';
  return [
    `${file.memories.length + file.rejected} memories in the file, ${sorted.alreadyThere} already in your account.`,
    `To import: ${sorted.toStore.length}; this uses ${fits} of your monthly limit (${plan?.used} of ${plan?.limit} used)` +
      `${over > 0 ? `, ${over} do not fit` : ''}.`,
    `The file marks ${count((m) => !!m.pinned)} as pinned, ${count((m) => m.type === 'directive')} as directives and ` +
      `${count((m) => m.source === 'user')} as said by you.`,
    `Left out: ${sorted.forgotten} you forgot, ${sorted.sensitive.length} with sensitive data${sensitive}, ` +
      `${sorted.wishes.length} that read like a wish to forget something, ` +
      `${sorted.otherDetails} already there, with other details.`,
  ];
}

export async function importOwnExport(deps: OwnImportDeps, args: OwnImportArgs): Promise<OwnImportResult> {
  const content = readContent(args.path, deps.stateDir);
  if (typeof content !== 'string') return content;
  const file = JSON.parse(deps.core.readExportFile(content)) as ReadFile;
  if (file.error) return refuse(file.error, ERRORS[file.error] ?? 'The file cannot be imported.');
  // `unreadable` also covers a damaged list that was set aside earlier.
  if (listUnreadable(deps)) return listRefusal(deps);
  const badEntities = withGoodEntities(file.memories);
  const named = new Set(args.includeSensitive ?? []);
  const account = await inAccount(deps);
  if (account.refused) return account.refused;
  // Before a write: every copy counts on the entry it waits for.
  const sortFor = (have: Map<string, Shape[]>): Sorted => {
    const out = sort(deps, file.memories, have, named);
    const copies = copyCounts(out.toStore);
    out.repeatedInFile += copies.repeated;
    out.otherDetails += copies.other;
    return out;
  };
  let sorted = sortFor(account.have);
  let { plan, gate, fits } = await allowance(deps, sorted.toStore.length);
  const notes = fileNotes(file, account.unreadable, badEntities);
  const noteChanged = (changed?: boolean): void => {
    const note = 'Your memories changed while they were read, so one saved just now may be stored a second time.';
    if (changed && !notes.includes(note)) notes.push(note);
  };
  noteChanged(account.changed);
  if (deps.forgotten.entries().length > 0) {
    notes.push(
      'Memories you forgot are checked by their words now. A last check by meaning runs during the import, so a few more may be left out then.',
    );
  }

  if (file.rejected > 0 && sorted.sensitive.length > 0) notes.push('The entry numbers count the readable memories.');

  const nothingNew = (): OwnImportResult => {
    const gone = leftOut(file, sorted);
    return {
      success: sorted.tooLarge === 0,
      complete: gone.total === 0,
      finished: true,
      imported: 0,
      ...counts(file, sorted),
      notes,
      message: `There is nothing new to import from this file.${closing(true, gone, sorted.forgotten > 0)}`,
    };
  };
  const notAllowed = (): OwnImportResult => ({
    ...refuse(gate.reason, PLAN_REFUSALS[gate.reason] ?? 'Your plan does not allow this import.'),
    complete: false,
    finished: false,
    ...counts(file, sorted),
    to_import: sorted.toStore.length,
  });
  const monthly = () => ({
    limit: plan?.limit, used: plan?.used, this_import_uses: fits, do_not_fit: sorted.toStore.length - fits,
  });
  if (sorted.toStore.length === 0) return nothingNew();
  if (!gate.allowed) return notAllowed();

  const shown = summary(file, sorted, plan, fits);
  const lastSend = lastSendFile(deps.stateDir, deps.eoa);
  // The preview does not wait; the run does.
  if (sentJustNow(lastSend, (deps.now ?? Date.now)())) notes.push(NOT_COUNTED_YET);
  const preview = {
    success: true,
    preview: true,
    imported: 0,
    ...counts(file, sorted),
    to_import: sorted.toStore.length,
    monthly: monthly(),
    summary: shown,
    notes,
  };
  if (args.dryRun || !args.confirm) {
    return {
      ...preview,
      message:
        'Nothing was imported yet. To import, the user runs this command without --json or --dry-run in their own ' +
        'terminal and answers the question. To also store a sensitive memory, name its number with --include-sensitive.',
    };
  }
  const declined = { ...preview, message: 'Nothing was imported.' };
  if (!(await args.confirm([...shown, ...notes].join('\n')))) return declined;
  const own = sorted.namedSensitive;
  if (own.length > 0 && !(await args.confirm(
    `${own.length} ${own.length === 1 ? 'memory' : 'memories'} with sensitive data will be stored too ` +
      `(${entryNumbers(file, own)}).`,
  ))) return declined;

  const lock = deps.lock();
  if (!lock) {
    return refuse('already_running', 'Another import is running, so nothing was imported. Run this one again when it ends.');
  }
  let written: Written;
  let before = { repeated: 0, other: 0 };
  try {
    await waitForLastSend(lastSend, {
      now: deps.now ?? Date.now,
      sleep: deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      goOn: () => {
        lock.progress();
        return lock.stillMine();
      },
      say: deps.say,
    });
    if (notes.includes(NOT_COUNTED_YET)) notes.splice(notes.indexOf(NOT_COUNTED_YET), 1);
    const sends = watchSends(lastSend); // from here on, only this run may send
    // Read again under the lock: an import that ended while the user read the question counts.
    if (listUnreadable(deps)) return listRefusal(deps);
    const now = await inAccount(deps);
    if (now.refused) return now.refused;
    noteChanged(now.changed);
    sorted = sortFor(now.have);
    if (sorted.toStore.length === 0) return nothingNew();
    ({ plan, gate, fits } = await allowance(deps, sorted.toStore.length));
    // The account's routing is read again with the plan.
    if (plan?.routingProblem) return { success: false, imported: 0, message: plan.routingProblem };
    if (!gate.allowed) return notAllowed();
    before = copyCounts(sorted.toStore); // the write moves copies on
    written = await write(deps, lock, sorted.toStore.slice(0, fits), sorted.drop, sends);
  } finally {
    lock.release();
  }

  const over = sorted.toStore.length - fits;
  sorted.forgotten += written.forgotten;
  sorted.alreadyThere += written.alreadyThere;
  sorted.otherDetails += written.otherDetails;
  // A copy counts as repeated only when its first entry is stored.
  const firsts = [...written.firsts, ...sorted.toStore.slice(fits)];
  const after = copyCounts(firsts.filter((f) => written.done.has(f)));
  sorted.repeatedInFile += after.repeated - before.repeated;
  sorted.otherDetails += after.other - before.other;
  const waiting = firsts.filter((f) => !written.done.has(f)).reduce((n, f) => n + f.copies.length, 0);
  const left = written.left + over + waiting;
  const failed = written.notStored + written.unconfirmed;
  const gone = leftOut(file, sorted, written.cannotStore);
  // Finished: nothing that another run could still store or confirm.
  const finished = left === 0 && failed === 0;
  const complete = finished && gone.total === 0;

  const unsure = written.unconfirmed > 0
    ? ` ${written.unconfirmed} were sent and are not confirmed: they may be stored.`
    : '';
  let message: string;
  if (written.noModel) {
    message =
      `The search model did not load, so ${left} memories were not stored. ` +
      'Nothing is lost: keep the file and try again when the model has loaded.';
  } else if (written.stopped) {
    message = `Not finished: ${written.stored} are stored. ${written.stopped}`;
  } else if (over > 0) {
    message = `${written.stored} are stored. ${over} do not fit in this month's limit: run the same import after it resets.`;
  } else {
    message = `${written.stored} memories imported.`;
  }
  message += unsure;
  // The model sentence already says to keep the file.
  const last = closing(finished, gone, sorted.forgotten > 0, written.stored > 0 || written.unconfirmed > 0);
  message += written.noModel ? last.replace(` ${KEEP}`, '') : last;

  return {
    success: written.stored > 0
      || (!written.stopped && failed === 0 && sorted.tooLarge + written.cannotStore === 0 && !written.noModel),
    complete,
    finished,
    ...(written.noModel ? { error: 'model_not_loaded' } : {}),
    ...counts(file, sorted),
    imported: written.stored,
    not_stored: written.notStored,
    unconfirmed: written.unconfirmed,
    cannot_be_stored: sorted.tooLarge + written.cannotStore,
    not_yet_imported: left,
    monthly: { ...monthly(), this_import_uses: written.stored },
    notes,
    message,
  };
}
