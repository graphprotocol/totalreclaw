/**
 * What a log line may say about a failed LLM call: the error type, the HTTP
 * status, the system error code, a fixed kind and the provider's error type.
 * Never the message, which can quote the provider's answer, and that can
 * quote the conversation.
 */
type Fields = {
  name?: unknown; message?: unknown; code?: unknown; cause?: unknown;
  httpStatus?: unknown; lastStatus?: unknown; status?: unknown;
};

export function llmErrorLabel(err: unknown): string {
  // The error and what it wraps.
  const chain: Fields[] = [];
  for (let e = err; e && typeof e === 'object' && chain.length < 5; e = (e as Fields).cause) chain.push(e as Fields);
  const messages = chain.map((e) => (typeof e.message === 'string' ? e.message : ''));
  const rawName = err instanceof Error ? err.name : typeof err;
  let label = /^\w{1,40}$/.test(rawName) ? rawName : 'Error';

  const status =
    chain.flatMap((e) => [e.httpStatus, e.lastStatus, e.status]).find((v) => typeof v === 'number') ??
    messages.map((m) => /\bAPI (\d{3})\b/.exec(m)?.[1]).find(Boolean);
  const code = chain.map((e) => e.code).find((c): c is string => typeof c === 'string' && /^[A-Z_]{3,40}$/.test(c));
  if (status !== undefined) label += ` http=${status}`;
  if (code) label += ` code=${code}`;

  if (
    chain.some((e) => e.name === 'TimeoutError' || e.name === 'AbortError') ||
    code?.includes('TIMEOUT') ||
    (status === undefined && messages.some((m) => /^(LLM call failed: )?The operation was aborted/.test(m)))
  ) {
    label += ' timeout';
  } else if (status === undefined && ((code && !code.startsWith('LLM_')) || messages.some((m) => /^(LLM call failed: )?fetch failed/.test(m)))) {
    label += ' network';
  } else if (chain.some((e) => e.name === 'SyntaxError')) {
    label += ' bad response';
  }

  const type = messages
    .flatMap((m) => [...m.matchAll(/"(?:type|code)"\s*:\s*"([a-z_]{1,40})"/g)].map((x) => x[1]))
    .find((t) => t !== 'error');
  if (type) label += ` type=${type}`;
  return label;
}
