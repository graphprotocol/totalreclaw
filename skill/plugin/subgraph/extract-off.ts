/**
 * A copy of mcp/src/capture/extract-off.ts; the two must stay the same in what they do.
 *
 * The time for which the user switched automatic capture off, kept in the file
 * `extract-off` next to the state file, so that a restart does not forget it.
 * The plugin and the MCP server share it. The content is "<from>" while capture
 * is off and "<from> <to>" once it is on again (milliseconds). Nothing said in
 * that time is read; the file is deleted once every mark has it closed.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface OffTime {
  from: number;
  /** Set once, by the first poll that sees capture on again. */
  to?: number;
}

/** A clock that went back: the start is not known, so it counts from the beginning. */
const span = (from: number, to: number): { from: number; to: number } => ({ from: from <= to ? from : 0, to });

/** Undefined without the file. One that cannot be read counts from the beginning. */
export function readOffTime(file: string): OffTime | undefined {
  try {
    const [from, to] = fs.readFileSync(file, 'utf8').trim().split(' ').map(Number);
    if (!Number.isFinite(from)) return { from: 0 };
    return Number.isFinite(to) ? span(from!, to!) : { from: from! };
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : { from: 0 };
  }
}

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: 0o600 });
};

/**
 * Capture is off. `lastOn` is the last time it was seen on, 0 if never. The
 * first `from` stays, also when capture was on again in between and the time
 * was not yet closed. Throws when the file cannot be written.
 */
export function noteCaptureOff(file: string, lastOn: number): void {
  const known = readOffTime(file);
  if (!known) write(file, String(lastOn));
  else if (known.to !== undefined) write(file, String(known.from));
}

/** Capture is on: the end of the off time, if there is one, is set now, once. */
export function noteCaptureOn(file: string, now: number): OffTime | undefined {
  const known = readOffTime(file);
  if (!known || known.to !== undefined) return known;
  const ended = span(known.from, now);
  try {
    write(file, `${ended.from} ${ended.to}`);
  } catch {
    // The end stays in the answer; a later poll sets it again.
  }
  return ended;
}

export function clearOffTime(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    // It stays: the next poll closes the time again.
  }
}
