/**
 * What is said while the user has automatic extraction switched off is never
 * read, in known chats too, also over a restart. The MCP server on the same
 * machine follows the same rule with the same file.
 *
 * `extract-off` (see extract-off.ts) holds the time until a poller has closed it
 * in its read positions. `extract-off-closed.json` keeps the closed times for
 * the hooks. register() runs more than once in a process, so each look reads the
 * files again.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { closeRange, isReadable, openRange, type Range } from '../chat-groups/closed.js';
import { clearOffTime, noteCaptureOff, noteCaptureOn, readOffTime } from './extract-off.js';

export interface OffSwitch {
  /** Looks at the setting now and notes a change. True while it is off. */
  observe(): boolean;
  /** Off before, on again now: the time to close in the read positions. */
  pending(): [number, number] | undefined;
  /** The positions hold that time now. */
  done(): void;
  /** May a text said at `saidAt` be read? */
  readable(saidAt: unknown): boolean;
}

// Per folder, for the whole process: the last look that found it on. 0: none, so
// it is not known since when it is off.
const lastOnAt = new Map<string, number>();
// Per folder: when a damaged list was first seen, if it cannot be written anew.
const damagedAt = new Map<string, number>();

const isRange = (r: unknown): r is Range =>
  Array.isArray(r) && Number.isFinite(r[0]) && (r[1] === null || Number.isFinite(r[1]));

export function createOffSwitch(dir: string, isOff: () => boolean, warn: (line: string) => void = () => {}): OffSwitch {
  const offFile = path.join(dir, 'extract-off');
  const keptFile = path.join(dir, 'extract-off-closed.json');
  let kept: Range[] | undefined;

  const cannotWrite = (file: string, err: unknown): void =>
    warn(`extractd: ${path.basename(file)} cannot be written (${(err as NodeJS.ErrnoException).code}); after a restart, what was said while extraction was off may be read`);
  /** False when it cannot be written. */
  const write = (next: Range[]): boolean => {
    const temp = `${keptFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      fs.renameSync(temp, keptFile);
      return true;
    } catch (err) {
      cannotWrite(keptFile, err);
      return false;
    }
  };
  /** A damaged list closes everything up to when it is first seen, and is written anew. */
  const ranges = (): Range[] => {
    if (kept) return kept;
    try {
      const read: unknown = JSON.parse(fs.readFileSync(keptFile, 'utf8'));
      if (Array.isArray(read) && read.every(isRange)) return (kept = read);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return (kept = []);
    }
    const at = damagedAt.get(dir) ?? Date.now();
    kept = [[0, at]];
    if (write(kept)) {
      damagedAt.delete(dir);
      warn('extractd: the list of switched-off times was damaged; nothing said until now is read');
    } else damagedAt.set(dir, at);
    return kept;
  };
  const keep = (next: Range[]): void => {
    if (JSON.stringify(next) === JSON.stringify(ranges())) return;
    kept = next;
    write(next);
  };
  const close = (from: number, to: number): void => {
    if (!ranges().some((r) => r[0] === from && r[1] === to)) keep(closeRange(ranges(), from, to));
  };

  const observe = (): boolean => {
    kept = undefined;
    const off = isOff();
    const open = ranges().find((r) => r[1] === null);
    if (off) {
      const from = readOffTime(offFile)?.from ?? open?.[0] ?? lastOnAt.get(dir) ?? 0;
      try {
        noteCaptureOff(offFile, from);
      } catch (err) {
        cannotWrite(offFile, err);
      }
      if (!open) keep(openRange(ranges(), from));
    } else {
      const now = Date.now();
      lastOnAt.set(dir, now);
      const ended = noteCaptureOn(offFile, now);
      if (ended) close(ended.from, ended.to!);
      else if (open) close(open[0], now);
    }
    return off;
  };

  return {
    observe,
    pending() {
      const at = readOffTime(offFile);
      return at?.to === undefined ? undefined : [at.from, at.to];
    },
    done() {
      const at = readOffTime(offFile);
      // Not one that is off again by now.
      if (at?.to === undefined) return;
      kept = undefined;
      close(at.from, at.to);
      clearOffTime(offFile);
    },
    readable: (saidAt) => isReadable(saidAt, ranges(), 0),
  };
}
