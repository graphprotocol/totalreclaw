/**
 * When an import last sent a batch, for the next one: the index is behind, and
 * a new process does not know what the old one sent. The file holds the time
 * alone (Unix milliseconds). Hermes and the OpenClaw plugin use the same file.
 */
import fs from 'node:fs';
import path from 'node:path';

/** How long after a send the index is sure to show it. */
export const VISIBLE_AFTER_MS = 60 * 1000;

const fileOf = (stateDir: string, eoa: string): string =>
  path.join(stateDir, `import-last-send-${eoa.toLowerCase()}`);

export function noteSend(stateDir: string, eoa: string, now: number, log: (line: string) => void): void {
  const file = fileOf(stateDir, eoa);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, String(now), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    log(`[import] could not note the time of the send (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
  }
}

/**
 * How long a new run still has to wait before it reads what is stored. A time
 * in the future, or a file that cannot be read, is a full wait, once: the file
 * is written over with the time now.
 */
export function waitForLastSend(stateDir: string, eoa: string, now: number, log: (line: string) => void): number {
  let text: string;
  try {
    text = fs.readFileSync(fileOf(stateDir, eoa), 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    text = '';
  }
  const at = /^\d+$/.test(text) ? Number(text) : NaN;
  if (at <= now) return Math.max(0, at + VISIBLE_AFTER_MS - now);
  noteSend(stateDir, eoa, now, log);
  return VISIBLE_AFTER_MS;
}
