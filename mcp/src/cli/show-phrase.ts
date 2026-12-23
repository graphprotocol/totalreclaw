/**
 * `show-phrase`: the way a user reads the recovery phrase back. It prints the
 * phrase, so it runs in the user's own terminal only (#984): stdin and stdout
 * are a terminal and no agent started the shell. Same rule as the OpenClaw
 * plugin's `onboard`. This is a second layer, not a barrier: not every shell an
 * agent can reach is marked, and a process can change its environment.
 */

import * as fs from 'fs';

/** Set by OpenClaw and by coding agents in the shells they start. Presence counts. */
export const AGENT_SHELL_MARKERS = [
  'OPENCLAW_SHELL',
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'CODEX_SANDBOX',
  'CURSOR_AGENT',
  'GEMINI_CLI',
  'AI_AGENT',
] as const;

export interface ShowPhraseIo {
  env: NodeJS.ProcessEnv;
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
  credentialsPath: string;
  print: (line: string) => void;
  fail: (line: string) => void;
}

/** Returns the exit code. A refusal reads nothing. */
export function showPhrase(io: ShowPhraseIo): number {
  const marked = AGENT_SHELL_MARKERS.some((name) => io.env[name] !== undefined);
  if (marked || io.stdin.isTTY !== true || io.stdout.isTTY !== true) {
    const cause = marked
      ? 'a coding agent or OpenClaw started this shell'
      : 'input or output is not a terminal here';
    io.fail(
      `show-phrase works only in your own terminal: ${cause}, so nothing was shown. ` +
        'Run it in a terminal that you opened yourself.',
    );
    return 1;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(io.credentialsPath, 'utf-8')) as { mnemonic?: string };
    if (parsed.mnemonic) {
      io.print(parsed.mnemonic);
      return 0;
    }
    io.fail('No recovery phrase found in credentials. Re-run setup.');
  } catch {
    io.fail(`No credentials found at ${io.credentialsPath}. Run setup first.`);
  }
  return 1;
}
