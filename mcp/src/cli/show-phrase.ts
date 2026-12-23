/**
 * `show-phrase`: the way a user reads the recovery phrase back. It prints the
 * phrase, so it runs in the user's own terminal only (see `own-terminal.ts`).
 */

import * as fs from 'fs';
import { notOwnTerminal, type Terminal } from './own-terminal.js';

export interface ShowPhraseIo extends Terminal {
  credentialsPath: string;
  print: (line: string) => void;
  fail: (line: string) => void;
}

/** Returns the exit code. A refusal reads nothing. */
export function showPhrase(io: ShowPhraseIo): number {
  const refusal = notOwnTerminal(io);
  if (refusal) {
    io.fail(`show-phrase works only in your own terminal: ${refusal.cause}, so nothing was shown. ${refusal.wayOut}`);
    return 1;
  }
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(fs.readFileSync(io.credentialsPath, 'utf-8')) as Record<string, unknown>;
  } catch (error) {
    // A fixed text: no part of the file goes into the message.
    io.fail(
      (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? `There is no credentials file at ${io.credentialsPath}. If your MCP config sets TOTALRECLAW_RECOVERY_PHRASE, ` +
            'your phrase is there. If you have no account yet, ask your agent to set up TotalReclaw (totalreclaw_pair).'
        : `The file at ${io.credentialsPath} cannot be read. It can still hold your recovery phrase: ` +
            'keep a copy of the file first, and do not write over it.',
    );
    return 1;
  }
  // None of these may end in `setup`: it would make a new, empty vault.
  if (file?.version === 2) {
    const keys = file.keychain_wrapped === true ? "your computer's system keychain" : 'the account file';
    io.fail(
      `This machine does not hold your recovery phrase: ${keys} holds keys made from it, not the phrase. ` +
        'Only your own copy has the phrase.',
    );
    return 1;
  }
  const phrase = file?.mnemonic ?? file?.recovery_phrase;
  if (typeof phrase !== 'string' || !phrase) {
    io.fail(`${io.credentialsPath} holds no recovery phrase. Only your own copy has it.`);
    return 1;
  }
  if (phrase.trim().startsWith('__keychain__:')) {
    io.fail(
      "Your recovery phrase is in this computer's system keychain (another TotalReclaw client, " +
        'such as Hermes, put it there). show-phrase cannot read the keychain.',
    );
    return 1;
  }
  io.print(phrase);
  return 0;
}
