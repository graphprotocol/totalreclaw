/**
 * Which date a memory has, the same rule as the other clients: the
 * `created_at` inside the encrypted memory when it is readable, not before 2000
 * and not in the future; else the record's public date. For showing, sorting
 * and export. Queries stay on the record's date.
 */
const EARLIEST = Date.UTC(2000, 0, 1);
const ISO_START = /^\d{4}-\d{2}-\d{2}/;
const ZONE = /(Z|[+-]\d{2}:?\d{2})$/i;

/** The date text stored inside a memory, in any of the shapes it was written. */
export function storedCreatedAt(memory: unknown): string | undefined {
  const m = memory as { created_at?: unknown; ea?: unknown; metadata?: { created_at?: unknown } } | null;
  return [m?.created_at, m?.ea, m?.metadata?.created_at].find(
    (v): v is string => typeof v === "string" && v !== "",
  );
}

export function memoryDate(memory: unknown, recordDate: Date): Date {
  const text = storedCreatedAt(memory);
  if (!text || !ISO_START.test(text)) return recordDate;
  const iso = text.replace(" ", "T");
  // A time without a zone is UTC, not this computer's time.
  const ms = Date.parse(iso.includes("T") && !ZONE.test(iso) ? `${iso}Z` : iso);
  return ms >= EARLIEST && ms <= Date.now() ? new Date(ms) : recordDate;
}
