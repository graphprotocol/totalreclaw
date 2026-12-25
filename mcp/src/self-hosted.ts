/**
 * Self-hosted mode is not available yet (#951). A server that is asked for it
 * starts, so that the host can show why, and answers every tool with one
 * message. It never uses the managed service in its place: the user decides.
 */

import type { ToolResponse } from './tools/types.js';

/** True when TOTALRECLAW_SELF_HOSTED has any value except a plain "no". */
export function isSelfHostedRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return !['', 'false', '0', 'no', 'off'].includes((env.TOTALRECLAW_SELF_HOSTED ?? '').trim().toLowerCase());
}

export const SELF_HOSTED_MESSAGE =
  'Self-hosted mode is not available yet, so TotalReclaw is off: nothing is stored, read or sent. ' +
  'To use the managed service, the user removes TOTALRECLAW_SELF_HOSTED from the settings of this MCP server ' +
  '(and TOTALRECLAW_SERVER_URL, if it names their own server) and restarts the app. ' +
  'Details: https://github.com/graphprotocol/totalreclaw/issues/951';

/** The answer of every tool while self-hosted mode is asked for. */
export function selfHostedResponse(): ToolResponse {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: 'self_hosted_not_available', message: SELF_HOSTED_MESSAGE }) }],
    isError: true,
  };
}
