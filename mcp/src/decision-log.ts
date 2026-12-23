/**
 * The local decision log, `decisions.jsonl`, shared with the OpenClaw plugin.
 *
 * A row for a replaced memory keeps that memory for pin recovery. It is stored
 * only encrypted with the vault key, as `loser_claim_enc` (#1020). Older
 * clients wrote `loser_claim_json` in readable form; such rows are encrypted
 * here when they are met.
 *
 * No lock: a row another process appends during a rewrite can be lost.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/** Replace the log with `content`: a 0600 temporary file, synced, then renamed. */
export function writeDecisionLog(content: string): void {
  const target = decisionsLogPath();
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
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/**
 * One row without readable memory text. Undefined when the line must go: a
 * torn row can hold text. Without a key the text is left out.
 */
export function sealDecisionLine(line: string, key?: Buffer): string | undefined {
  if (!line.includes('"loser_claim_json"')) return line;
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { loser_claim_json: text, ...rest } = row;
  if (typeof text === 'string' && text.length > 0 && key) rest.loser_claim_enc = encrypt(text, key);
  return JSON.stringify(rest);
}

/** `content` with every row sealed. */
export function sealDecisionRows(content: string, key: Buffer): string {
  if (!content.includes('"loser_claim_json"')) return content;
  const lines = content
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => sealDecisionLine(l, key))
    .filter((l): l is string => l !== undefined);
  return lines.map((l) => `${l}\n`).join('');
}

/** Encrypt the rows an older client left in readable form. Never throws. */
export function sealDecisionLog(key: Buffer): void {
  try {
    const content = readLog();
    const sealed = sealDecisionRows(content, key);
    if (sealed !== content) writeDecisionLog(sealed);
  } catch {
    // Best-effort: the next write or start tries again.
  }
}

/** Remove the rows whose loser or winner is one of `ids`. Never throws. */
export function removeDecisionRows(ids: string[], owner?: string): void {
  try {
    const gone = new Set(ids);
    const named = (id: unknown): boolean =>
      typeof id === 'string' && (gone.has(id) || (!!owner && gone.has(payloadId(owner, id))));
    const lines = readLog().split('\n').filter((l) => l.length > 0);
    const kept = lines.filter((line) => {
      try {
        const row = JSON.parse(line) as { existing_claim_id?: unknown; new_claim_id?: unknown };
        return !named(row.existing_claim_id) && !named(row.new_claim_id);
      } catch {
        return !ids.some((id) => line.includes(id));
      }
    });
    if (kept.length !== lines.length) writeDecisionLog(kept.map((l) => `${l}\n`).join(''));
  } catch {
    // Best-effort.
  }
}

function payloadId(owner: string, id: string): string {
  try {
    return toPayloadId(owner, id);
  } catch {
    return id;
  }
}
