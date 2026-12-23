/**
 * What a log line may say about a failed LLM call: the error type, the HTTP
 * status and whether it timed out. Never the message, which can quote the
 * provider's answer, and that can quote the conversation.
 */
export function llmErrorLabel(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : '';
  const status = /\bAPI (\d{3})\b/.exec(message)?.[1];
  const timeout = /timeout|timed out|aborted/i.test(`${name} ${message.slice(0, 80)}`);
  return `${name}${status ? ` http=${status}` : ''}${timeout ? ' timeout' : ''}`;
}
