// GENERATED from skill/plugin/chat-groups/closed.ts by skill/scripts/sync-forget.mjs. Do not edit.
/**
 * Which text of a session may still be read for memory: only what was said while
 * memory was on. A range is closed to every reader, for good. Times are in ms.
 * Pure; the same rows as the other clients are in
 * tests/parity/fixtures/chat-groups-v1.json.
 */

/** From, to. `null`: a turn without memory is running, or never ended. */
export type Range = [number, number | null];

const MAX_RANGES = 20;

/** Too many: the two oldest become one. That closes more, never less. */
function capped(ranges: Range[]): Range[] {
  if (ranges.length <= MAX_RANGES) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const [a, b, ...rest] = sorted;
  const to = a[1] === null || b[1] === null ? null : Math.max(a[1], b[1]);
  return [[a[0], to], ...rest];
}

/** A turn without memory starts. */
export function openRange(ranges: Range[], from: number): Range[] {
  const open = ranges.find((r) => r[1] === null);
  const others = ranges.filter((r) => r !== open);
  return capped([...others, [open ? Math.min(open[0], from) : from, null]]);
}

/** A turn without memory ended at `to`: it holds `from` to `to`. */
export function closeRange(ranges: Range[], from: number, to: number): Range[] {
  const open = ranges.find((r) => r[1] === null);
  const others = ranges.filter((r) => r !== open);
  return capped([...others, [open ? Math.min(open[0], from) : from, to]]);
}

/** A turn with memory starts: one that never ended stops here. */
export const endOpen = (ranges: Range[], to: number): Range[] =>
  ranges.map((r) => (r[1] === null ? [r[0], Math.max(r[0], to)] : r));

/**
 * `floor`: nothing up to then is read (the group was not allowed). With any
 * limit at all, a text without a time counts as older.
 */
export function isReadable(saidAt: unknown, ranges: Range[], floor: number): boolean {
  if (ranges.length === 0 && floor <= 0) return true;
  const at = typeof saidAt === 'string' ? Date.parse(saidAt) : typeof saidAt === 'number' ? saidAt : NaN;
  return at > floor && !ranges.some(([from, to]) => at >= from && (to === null || at <= to));
}
