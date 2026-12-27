/**
 * What is said while the user has automatic extraction switched off is never
 * read, in known chats too, also over a restart. The MCP server on the same
 * machine follows the same rule with the same file.
 *
 * `extract-off` (times in ms): "<from>" while off; "<from> <to>" once it is on
 * again, until a poller has closed that time in its read positions and deleted
 * the file. `extract-off-closed.json` keeps the closed times for the hooks.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { closeRange, isReadable, openRange, type Range } from '../chat-groups/closed.js';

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

export function createOffSwitch(dir: string, isOff: () => boolean, warn: (line: string) => void = () => {}): OffSwitch {
  const offFile = path.join(dir, 'extract-off');
  const keptFile = path.join(dir, 'extract-off-closed.json');
  // The last look that found it on. 0: none, so it is not known since when it is off.
  let lastOnAt = 0;
  let kept: Range[] | undefined;

  const write = (file: string, content: string): void => {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, content, { mode: 0o600 });
    } catch (err) {
      warn(`extractd: ${path.basename(file)} cannot be written (${(err as NodeJS.ErrnoException).code}); after a restart, what was said while extraction was off may be read`);
    }
  };
  /** Undefined: no file. A file that cannot be read closes everything. */
  const marker = (): { from: number; to?: number; raw: string } | undefined => {
    let raw: string;
    try {
      raw = fs.readFileSync(offFile, 'utf8');
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : { from: 0, raw: '' };
    }
    const [from, to] = raw.trim().split(/\s+/).map(Number);
    if (!Number.isFinite(from)) return { from: 0, raw };
    return { from: from!, to: Number.isFinite(to) ? to : undefined, raw };
  };
  const ranges = (): Range[] => {
    if (kept) return kept;
    try {
      const read: unknown = JSON.parse(fs.readFileSync(keptFile, 'utf8'));
      kept = Array.isArray(read) ? (read as Range[]) : [[0, Date.now()]];
    } catch (err) {
      kept = (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : [[0, Date.now()]];
    }
    return kept;
  };
  const keep = (next: Range[]): void => {
    if (JSON.stringify(next) === JSON.stringify(ranges())) return;
    kept = next;
    write(keptFile, JSON.stringify(next));
  };

  const observe = (): boolean => {
    const off = isOff();
    const at = marker();
    const open = ranges().find((r) => r[1] === null);
    if (off) {
      const from = at?.from ?? open?.[0] ?? lastOnAt;
      // Off again before the time was closed: one longer time.
      if (!at || at.to !== undefined) write(offFile, String(from));
      if (!open) keep(openRange(ranges(), from));
    } else {
      const now = Date.now();
      lastOnAt = now;
      if (at && at.to === undefined) write(offFile, `${at.from} ${now}`);
      if (open || (at && at.to === undefined)) keep(closeRange(ranges(), at?.from ?? open![0], at?.to ?? now));
    }
    return off;
  };

  return {
    observe,
    pending() {
      const at = marker();
      return at?.to === undefined ? undefined : [at.from, at.to];
    },
    done() {
      const at = marker();
      // Not one that is off again by now.
      if (at?.to === undefined) return;
      keep(closeRange(ranges(), at.from, at.to));
      try {
        fs.unlinkSync(offFile);
      } catch {
        // It stays: the next poll closes the time again.
      }
    },
    readable: (saidAt) => isReadable(saidAt, ranges(), 0),
  };
}
