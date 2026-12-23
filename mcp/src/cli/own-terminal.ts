/**
 * Commands that print the recovery phrase (`setup`, `show-phrase`) run in the
 * user's own terminal only (#984): stdin and stdout are a terminal and no agent
 * started the shell. Same rule as the OpenClaw plugin's `onboard`. This is a
 * second layer, not a barrier: not every shell an agent can reach is marked,
 * and a process can change its environment.
 */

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

export interface Terminal {
  env: NodeJS.ProcessEnv;
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
}

/** Why this is not the user's own terminal, or undefined when it is. */
export function notOwnTerminal({ env, stdin, stdout }: Terminal): string | undefined {
  if (AGENT_SHELL_MARKERS.some((name) => env[name] !== undefined)) {
    return 'a coding agent or OpenClaw started this shell';
  }
  return stdin.isTTY === true && stdout.isTTY === true ? undefined : 'input or output is not a terminal here';
}
