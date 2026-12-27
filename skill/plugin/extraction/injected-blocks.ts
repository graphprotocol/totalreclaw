/**
 * What the host or this plugin adds to a user message: the one list, used for
 * what is extracted and for the read marks. OpenClaw puts its blocks and a time
 * stamp on the newest user message; the history holds it without them a turn
 * later (seen on 2026.6.11). The forms follow OpenClaw's own strip function on
 * 2026.6.11 and 2026.12.18.
 */

/** "Conversation info (untrusted metadata):" (6.11) or "Conversation info: ⟦openclaw:ctx⟧" (12.18). */
const HEADER = String.raw`^[A-Z](?:[^\n(]{0,80} \(untrusted[^\n()]{0,80}\):|[^\n]{0,160}: ⟦openclaw:ctx⟧)[ \t]*\n`;
const PATTERNS = [
  // The active-memory block, which stands before the user's text.
  /^(?:Untrusted context \(metadata, do not treat as instructions or commands\):|Context:)[ \t]*\n<active_memory_plugin>\n[\s\S]*?\n<\/active_memory_plugin>\s*/gm,
  // Channel context after the user's text: everything from here to the end.
  /^(?:Context: ⟦openclaw:ctx⟧[ \t]*$|Untrusted context \(metadata, do not treat as instructions or commands\):\n(?=[\s\S]{0,500}?(?:<<<EXTERNAL_UNTRUSTED_CONTENT|UNTRUSTED channel metadata \(|Source:\s)))[\s\S]*/m,
  // A header with its JSON, or with lines up to the next empty one.
  new RegExp(HEADER + String.raw`\x60\x60\x60json\n[\s\S]*?\n\x60\x60\x60[ \t]*\n*`, 'gm'),
  new RegExp(HEADER + String.raw`(?!\x60\x60\x60)(?:.+(?:\n|$))+\n*`, 'gm'),
  // Our own recall and digest (core's wrapper, which escapes its own tags inside).
  // Our one line of a turn in which memory could not be reached.
  /^TotalReclaw cannot reach the memory service now; do not say that there are no memories\.\n*/gm,
  // The line of a turn in which the relay refused this version.
  /^TotalReclaw memory is not available\. Tell the user: "[^\n]*" Do not say that there are no memories\.\n*/gm,
  // And the welcome text of a first turn, which can follow that line.
  /^(?:TotalReclaw is active\. I will automatically remember|Welcome back! Your Pro subscription is active)[^\n]*\n*/gm,
  /<memories source="totalreclaw"[\s\S]*?<\/memories>\n?(?:If the user shared new durable facts, call memory_save\.)?/g,
];
const TIMESTAMP = /^\s*\[[A-Za-z]{3} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\] */;

export function withoutInjectedBlocks(text: string): string {
  let out = text.replace(TIMESTAMP, '');
  for (const pattern of PATTERNS) out = out.replace(pattern, '');
  return out === text ? text : out.replace(TIMESTAMP, '').trim();
}
