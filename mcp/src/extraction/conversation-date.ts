/**
 * The line that tells the extraction LLM when the conversation took place (core
 * `conversationDateNote`, as in Hermes). From the messages' own `timestamp`
 * only: with none there is no line, never today's date by guess.
 */

let timeZone: string | undefined;

/** The user's time zone where the host has one; else the computer's. */
export function setDateTimeZone(zone: string | undefined): void {
  timeZone = zone;
}

/** `agents.defaults.userTimezone` of OpenClaw's settings, when it is set. */
export function useUserTimeZone(agents: unknown): void {
  setDateTimeZone((agents as { defaults?: { userTimezone?: string } } | undefined)?.defaults?.userTimezone);
}

/** Core's words for a YYYY-MM-DD date; '' when this core has none. */
export function dateNote(day: string): string {
  const core = require('@totalreclaw/core') as { conversationDateNote?: (date: string) => string };
  return core.conversationDateNote?.(day) ?? '';
}

/** The date a time falls on for the user, or ''. A time without a zone keeps its own date. */
function localDay(value: unknown): { at: number; day: string } | null {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}([T ][\d:.]+)?$/.test(value)) {
    const at = Date.parse(value);
    return Number.isFinite(at) ? { at, day: value.slice(0, 10) } : null;
  }
  const at = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return null;
  const options: Intl.DateTimeFormatOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  try {
    return { at, day: new Intl.DateTimeFormat('en-CA', { ...options, timeZone }).format(date) };
  } catch {
    return { at, day: new Intl.DateTimeFormat('en-CA', options).format(date) };
  }
}

/**
 * One date for one call: that of the newest message that has a time. None when
 * the messages are more than a day apart: it would be wrong for some of them.
 */
export function dateNoteFor(messages: unknown[]): string {
  let newest: { at: number; day: string } | null = null;
  let oldest = Infinity;
  for (const message of messages) {
    const said = localDay((message as { timestamp?: unknown } | null)?.timestamp);
    if (!said) continue;
    if (!newest || said.at > newest.at) newest = said;
    oldest = Math.min(oldest, said.at);
  }
  // A time before 2000 is not one (seconds read as milliseconds give 1970).
  return newest && newest.day >= '2000' && newest.at - oldest <= 86_400_000 ? dateNote(newest.day) : '';
}
