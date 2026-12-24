/** Core's filter, as this host loads it. */
export function corePiiFilter(text: string): string {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const core = require('@totalreclaw/core') as typeof import('@totalreclaw/core');
  return core.piiFilter(text);
}
