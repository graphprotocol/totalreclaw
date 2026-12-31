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

export function noteSend(stateDir: string, eoa: string, now: number, log: (line: string) => void): boolean {
  const file = fileOf(stateDir, eoa);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, String(now), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (err) {
    log(`[import] could not note the time of the send (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    return false;
  }
}

/**
 * One run's view of the file: what it held when the run's wait ended, then what
 * the run wrote. Anything else means another program is sending an import, and
 * the run stops before its next send. It does not write over that program's time.
 */
export function watchSends(stateDir: string, eoa: string, log: (line: string) => void) {
  const read = (): string | null => {
    try {
      return fs.readFileSync(fileOf(stateDir, eoa), 'utf8').trim();
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : '';
    }
  };
  let expected = read();
  let seen = false;
  const others = (): boolean => (seen ||= read() !== expected);
  return {
    others,
    note(now: number): void {
      if (!others() && noteSend(stateDir, eoa, now, log)) expected = String(now);
    },
  };
}

/**
 * The time of the last send, undefined with none. A time in the future, or a
 * file that cannot be read, counts as a send just now, once: the file is
 * written over with the time now, unless `keep` (a preview only reads).
 */
export function lastSend(
  stateDir: string, eoa: string, now: number, log: (line: string) => void, keep = false,
): number | undefined {
  let text: string;
  try {
    text = fs.readFileSync(fileOf(stateDir, eoa), 'utf8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    text = '';
  }
  const at = /^\d+$/.test(text) ? Number(text) : NaN;
  if (at <= now) return at;
  if (!keep) noteSend(stateDir, eoa, now, log);
  return now;
}
