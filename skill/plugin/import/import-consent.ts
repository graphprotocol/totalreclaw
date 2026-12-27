/**
 * The question before `openclaw totalreclaw import` starts: where the text goes.
 */
import { createInterface } from 'node:readline';
import { atOwnTerminal } from '../pairing/onboarding-cli.js';

export interface ImportPreview {
  conversations?: number;
  total_chunks?: number;
  total_messages?: number;
  total_found?: number;
}

export function consentText(preview: ImportPreview, source: string, target: string | undefined): string {
  const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const { conversations, total_chunks: parts, total_messages: messages, total_found: found } = preview;
  if (parts === undefined) {
    return `This import reads ${found} ${found === 1 ? 'memory' : 'memories'} from ${source}. ` +
      (target ? `${target[0].toUpperCase()}${target.slice(1)} may get their text, to compare them with what is stored. ` : '') +
      'The result is stored encrypted.';
  }
  const what = conversations
    ? count(conversations, 'conversation')
    : `${count(parts, 'part')} of your conversations`;
  return `This import reads ${what} (${count(messages ?? 0, 'message')}) from ${source}. ` +
    `The text is sent to ${target} to pull out the facts. The result is stored encrypted.`;
}

export type ConsentAnswer = 'yes' | 'no' | 'no-terminal';

export interface ConsentTerminal {
  /** A person's own terminal: not a pipe, and not a shell that the agent runs. */
  isTTY: boolean;
  ask(question: string): Promise<string>;
}

const terminal: ConsentTerminal = {
  get isTTY() {
    return atOwnTerminal(process.env, process.stdin, process.stderr);
  },
  // On stderr, so that stdout stays JSON under `--json`.
  ask: (question) => new Promise((resolve) => {
    const lines = createInterface({ input: process.stdin, output: process.stderr });
    lines.on('close', () => resolve(''));
    lines.question(question, (answer) => {
      resolve(answer);
      lines.close();
    });
  }),
};

/** True when a question can be put to a person at their own terminal. */
export const canAskAtTerminal = (): boolean => terminal.isTTY;

/** Only a typed yes starts an import. */
export async function askImportConsent(text: string, io: ConsentTerminal = terminal): Promise<ConsentAnswer> {
  if (!io.isTTY) return 'no-terminal';
  const answer = await io.ask(`${text}\nStart the import? [y/N] `);
  return /^\s*y(es)?\s*$/i.test(answer) ? 'yes' : 'no';
}
