/** Parameter normalizers for `memory_save` (`force`, `replaces`). Same rules as MCP `remember-gate.ts`. */

/** `replaces` input: a non-empty string, trimmed; anything else is "not given". */
export function normalizeReplaces(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  return t.length > 0 ? t : undefined;
}

/** `force` input: true only for a real boolean true or the string "true". */
export function normalizeForce(raw: unknown): boolean {
  return raw === true || raw === 'true';
}
