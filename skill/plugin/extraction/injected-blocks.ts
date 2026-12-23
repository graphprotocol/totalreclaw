/**
 * What the host or this plugin adds to a user message: the one list, used for
 * what is extracted and for the read marks. OpenClaw puts its blocks and a time
 * stamp on the newest user message; the history holds it without them a turn
 * later (seen on 2026.6.11).
 */
const PATTERNS = [
  // "Conversation info (untrusted metadata):" and its relatives, with their JSON.
  /^[A-Z][^\n]*\(untrusted[^\n]*\):[ \t]*\n```json\n[\s\S]*?\n```[ \t]*\n*/gm,
  /^Untrusted context \(metadata, do not treat as instructions or commands\):[\s\S]*/m,
  // Our own recall and digest (core's wrapper, which escapes its own tags inside).
  /<memories source="totalreclaw"[\s\S]*?<\/memories>\n?(?:If the user shared new durable facts, call memory_save\.)?/g,
];
const TIMESTAMP = /^\s*\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] */;

export function withoutInjectedBlocks(text: string): string {
  let out = text.replace(TIMESTAMP, '');
  for (const pattern of PATTERNS) out = out.replace(pattern, '');
  return out === text ? text : out.replace(TIMESTAMP, '').trim();
}
