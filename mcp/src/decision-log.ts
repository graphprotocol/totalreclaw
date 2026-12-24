/**
 * The local decision log, `decisions.jsonl`, shared with the OpenClaw plugin.
 *
 * A row for a replaced memory keeps that memory for pin recovery. It is stored
 * only encrypted with the vault key, as `loser_claim_enc` (#1020). Older
 * clients wrote `loser_claim_json` in readable form; such rows are encrypted
 * here when they are met. Format: docs/specs/totalreclaw/client-consistency.md,
 * test vector: tests/parity/fixtures/decision-log-v1.json.
 *
 * No lock: a row another process appends during a rewrite can be lost.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { blobText } from './forget/sweep.js';
import { encrypt } from './subgraph/crypto.js';
import { toPayloadId } from './subgraph/fact-ids.js';

/** Path to `decisions.jsonl` in the active state dir. */
export function decisionsLogPath(): string {
  const override = process.env.TOTALRECLAW_STATE_DIR;
  const dir = override && override.length > 0 ? override : path.join(os.homedir(), '.totalreclaw');
  return path.join(dir, 'decisions.jsonl');
}

function readLog(): string {
  try {
    return fs.readFileSync(decisionsLogPath(), 'utf-8');
  } catch {
    return '';
  }
}

/**
 * Replace the log with `content`: write a 0600 temporary file, sync it, read it
 * back, then rename it over the log. A failure leaves the old file. A link is
 * followed, so that no readable copy stays behind it.
 */
export function writeDecisionLog(content: string): void {
  let target = decisionsLogPath();
  try {
    target = fs.realpathSync(target);
  } catch {
    // No file yet.
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${crypto.randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!fs.readFileSync(tmp).equals(Buffer.from(content, 'utf-8'))) {
      throw new Error('decision log: the new file does not read back');
    }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The row of a line, or undefined when the line is not a JSON object. */
function parseRow(line: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(line);
    return row && typeof row === 'object' && !Array.isArray(row) ? (row as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One row without readable memory text. Undefined when the line must go: a
 * line that is not a JSON object is a damaged row and can hold text. Without a
 * key the text is left out.
 */
export function sealDecisionLine(line: string, key?: Buffer): string | undefined {
  const row = parseRow(line);
  if (!row) return undefined;
  if (!('loser_claim_json' in row)) return line;
  const { loser_claim_json: text, ...rest } = row;
  if (typeof text === 'string' && text.length > 0 && key) rest.loser_claim_enc = encrypt(text, key);
  return JSON.stringify(rest);
}

/** `content` with every row sealed; the same string when nothing changes. */
export function sealDecisionRows(content: string, key: Buffer): string {
  const lines = content.split('\n').filter((l) => l.length > 0);
  const sealed = lines.map((l) => sealDecisionLine(l, key));
  if (sealed.every((l, i) => l === lines[i])) return content;
  return joinLines(sealed.filter((l): l is string => l !== undefined));
}

const joinLines = (lines: string[]): string => lines.map((l) => `${l}\n`).join('');

/** Encrypt the rows an older client left in readable form. Never throws. */
export function sealDecisionLog(key: Buffer): void {
  try {
    const content = readLog();
    const sealed = sealDecisionRows(content, key);
    if (sealed !== content) writeDecisionLog(sealed);
  } catch {
    // The old file stays; the next write or start tries again.
  }
}

export interface ForgottenInLog {
  /** Forgotten memory ids, in either form. */
  ids: string[];
  owner?: string;
  /** Text of the forgotten memory: rows that state it go too. */
  text?: string;
  /** Turns `loser_claim_enc` back into the claim JSON; throws if it cannot. */
  open?: (enc: string) => string;
}

/**
 * Remove the rows of forgotten memories: the replaced memory of a row (its
 * loser) has a forgotten id, or states the forgotten text. The winner's id does
 * not count: its row holds another memory. A row that cannot be opened stays
 * and is counted. Never throws.
 */
export function removeDecisionRows({ ids, owner, text, open }: ForgottenInLog): { unopened: number } {
  let unopened = 0;
  try {
    const gone = new Set(ids);
    const lines = readLog().split('\n').filter((l) => l.length > 0);
    if (lines.length === 0) return { unopened };
    // Half a character is dropped on both sides, as the forgotten list does.
    const norm = (value: string): string => getWasm().normalizeFactText(value.replace(/\p{Surrogate}/gu, ''));
    const forgotten = text ? norm(text) : '';
    const statesIt = (row: Record<string, unknown>): boolean => {
      if (!forgotten) return false;
      let claim: unknown = row.loser_claim_json;
      if (typeof row.loser_claim_enc === 'string') {
        try {
          if (!open) throw new Error('no key');
          claim = open(row.loser_claim_enc);
        } catch {
          unopened += 1;
          return false;
        }
      }
      const stated = typeof claim === 'string' ? blobText(claim) : null;
      return stated !== null && norm(stated) === forgotten;
    };
    const kept = lines.filter((line) => {
      const row = parseRow(line);
      if (!row) return false;
      const id = row.existing_claim_id;
      if (typeof id === 'string' && gone.has(owner ? payloadId(owner, id) : id)) return false;
      return !statesIt(row);
    });
    if (kept.length !== lines.length) writeDecisionLog(joinLines(kept));
  } catch {
    // Best-effort: the forget itself is done.
  }
  return { unopened };
}

let wasm: typeof import('@totalreclaw/core') | null = null;
function getWasm(): typeof import('@totalreclaw/core') {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  wasm ??= require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  return wasm;
}

function payloadId(owner: string, id: string): string {
  try {
    return toPayloadId(owner, id);
  } catch {
    return id;
  }
}
