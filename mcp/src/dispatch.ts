/**
 * Single tool-dispatch table for the TotalReclaw MCP server.
 *
 * One data-driven router for the managed service (`subgraph`):
 *
 *   - `TOOL_MANIFEST` is the tool list returned by ListTools.
 *   - `SUBGRAPH_POLICY` captures the per-tool cross-cutting behaviour
 *     (quota-error trapping + memory-context change notice) as data instead of
 *     copy-pasted `try`/`catch` arms.
 *   - `createCallToolHandler` is the router. The concrete handlers are injected
 *     as pre-bound "bundles" (name → handler) so this module stays free of the
 *     crypto/subgraph weight and is unit-testable with fakes.
 *
 * Routing order is preserved verbatim from the original entry point:
 *   1. `totalreclaw_setup` → removed-tool envelope (phrase-safety, 3.2.1).
 *   2. `totalreclaw_support` → available in every mode (incl. unconfigured).
 *   3. `totalreclaw_pair`    → available in every mode (incl. unconfigured).
 *   4. unconfigured mode     → (3.6.1: try a credentials hot-load first) not-configured
 *                              envelope for everything else.
 *   5. resolve the mode bundle, look up the handler, apply the policy, and
 *      wrap the whole thing in the shared quota → auth → generic error funnel.
 */

import type { Tool } from '@modelcontextprotocol/server';
import type { ToolResponse } from './tools/types.js';
import { shortErrorMessage } from './tools/write-errors.js';
import { isRefusedPhraseReason } from './subgraph/phrase.js';
import {
  rememberToolDefinition,
  recallToolDefinition,
  forgetToolDefinition,
  exportToolDefinition,
  importToolDefinition,
  importFromToolDefinition,
  importBatchToolDefinition,
  consolidateToolDefinition,
  statusToolDefinition,
  upgradeToolDefinition,
  debriefToolDefinition,
  supportToolDefinition,
  accountToolDefinition,
  pairToolDefinition,
} from './tools/index.js';
import { pinToolDefinition, unpinToolDefinition } from './tools/pin.js';
import { retypeToolDefinition } from './tools/retype.js';
import { setScopeToolDefinition } from './tools/set-scope.js';

export type ServerMode = 'subgraph' | 'unconfigured';

/**
 * The tool list advertised by ListTools. Always the same: a tool that is not
 * available says so when it is called.
 */
export const TOOL_MANIFEST = [
  rememberToolDefinition,
  recallToolDefinition,
  forgetToolDefinition,
  exportToolDefinition,
  importToolDefinition,
  importFromToolDefinition,
  importBatchToolDefinition,
  consolidateToolDefinition,
  statusToolDefinition,
  upgradeToolDefinition,
  debriefToolDefinition,
  supportToolDefinition,
  accountToolDefinition,
  pinToolDefinition,
  unpinToolDefinition,
  retypeToolDefinition,
  setScopeToolDefinition,
  pairToolDefinition,
  // The tool definitions declare `inputSchema.type` as `string` rather than the
  // literal `"object"` the SDK's `Tool` type wants; the widening is harmless at
  // runtime (they are all `"object"`). The cast keeps ListTools strongly typed.
] as Tool[];

/** A tool handler bound to the account state. */
export type ToolHandler = (args: unknown) => Promise<ToolResponse>;

/** Map of tool name → bound handler. */
export type HandlerBundle = Partial<Record<string, ToolHandler>>;

/**
 * Cross-cutting behaviour applied around a handler after routing.
 *  - `quotaGuard`: trap QUOTA_EXCEEDED and return the standard quota envelope
 *     instead of letting it bubble (the top-level catch produces the same
 *     envelope, but the guard keeps the original per-tool short-circuit).
 *  - `invalidateCache`: on success, tell subscribers that the memory-context
 *     resource changed.
 */
export interface ToolPolicy {
  quotaGuard?: boolean;
  invalidateCache?: boolean;
}

/** Per-tool policy. */
export const SUBGRAPH_POLICY: Record<string, ToolPolicy> = {
  totalreclaw_remember: { quotaGuard: true, invalidateCache: true },
  totalreclaw_forget: { invalidateCache: true },
  totalreclaw_import: { invalidateCache: true },
  totalreclaw_debrief: { quotaGuard: true, invalidateCache: true },
  totalreclaw_pin: { quotaGuard: true, invalidateCache: true },
  totalreclaw_unpin: { quotaGuard: true, invalidateCache: true },
  totalreclaw_retype: { quotaGuard: true, invalidateCache: true },
  totalreclaw_set_scope: { quotaGuard: true, invalidateCache: true },
};

/** Injected dependencies the router needs to route and to fail gracefully. */
export interface DispatchDeps {
  /** Current storage mode (`subgraph` | `unconfigured`). */
  getMode: () => ServerMode;
  /** Support tool handler — reachable in every mode. */
  handleSupport: ToolHandler;
  /** Pair tool handler — reachable in every mode. */
  handlePair: ToolHandler;
  /**
   * Mode-independent handlers (status / upgrade / account) that talk to the
   * relay directly.
   */
  common: HandlerBundle;
  /** Build the handler bundle of the loaded account. Called per request. */
  resolveBundle: () => Promise<HandlerBundle>;
  isQuotaExceededError: (error: unknown) => boolean;
  quotaExceededResponse: () => ToolResponse;
  isAuthError: (error: unknown) => boolean;
  authHintResponse: () => ToolResponse;
  /** Tell subscribers that the memory-context resource changed. */
  onMutate: () => void;
  /**
   * Set when startup found a credentials file it could not use (see
   * `UnusableCredentials`). Unconfigured-mode responses then explain that
   * instead of the generic setup guidance.
   */
  getUnusableCredentials?: () => UnusableCredentials | undefined;
  /**
   * Trigger B of the credential hot-load (3.6.1): called on a tool call while
   * unconfigured, before the not-configured envelope. Picks up a credentials
   * file written by another process (or one that changed since startup)
   * without a host restart. Never throws.
   */
  tryReload?: () => Promise<void>;
}

/** Response for the removed `totalreclaw_setup` tool (phrase-safety, 3.2.1). */
export function setupRemovedResponse(): ToolResponse {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: 'tool_removed',
        message:
          'The totalreclaw_setup tool was removed in @totalreclaw/mcp-server@3.2.1 ' +
          'for phrase-safety. To set up an account, call totalreclaw_pair: it returns a link and a ' +
          'PIN, and the user creates or enters their recovery phrase in the browser only — ' +
          'never in chat.',
      }),
    }],
    isError: true,
  };
}

/**
 * Why the server is unconfigured even though a credentials file exists: a
 * file written by another TotalReclaw client in a form this server can't
 * read (see `UnsupportedCredentialsError` in `subgraph/credentials.ts`).
 */
export interface UnusableCredentials {
  reason:
    | 'keychain_wrapped'
    | 'unknown_version'
    | 'bad_checksum'
    | 'non_canonical_whitespace'
    | 'invalid_credentials'
    | 'activation_failed';
  message: string;
  /** Set with `UnsupportedCredentialsError`: where the credential came from. */
  source?: 'env' | 'file';
}

function nextStepFor(unusable: UnusableCredentials): string {
  if (!isRefusedPhraseReason(unusable.reason)) {
    return (
      'Do not call totalreclaw_pair (it would refuse), and do not move, rename or delete the ' +
      'credentials file.'
    );
  }
  if (unusable.source === 'env') {
    return (
      'TOTALRECLAW_RECOVERY_PHRASE takes precedence over any pairing: the user must remove ' +
      "TOTALRECLAW_RECOVERY_PHRASE from the MCP server's configuration and restart it. Do not " +
      'call totalreclaw_pair until then.'
    );
  }
  return (
    'The user can pair a valid phrase: call totalreclaw_pair with replace=true only if the user ' +
    'asks; the pairing page makes the user confirm it. Do not move, rename or delete the ' +
    'credentials file.'
  );
}

/** Response when a tool is called before the server is configured. */
export function notConfiguredResponse(unusable?: UnusableCredentials): ToolResponse {
  if (unusable) {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'not_configured',
          reason: unusable.reason,
          message: `${unusable.message} Tell the user this plainly. ${nextStepFor(unusable)}`,
        }),
      }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: 'not_configured',
        message:
          'TotalReclaw is not set up yet. First ask the user if they are new to TotalReclaw or ' +
          'already have a recovery phrase. Then call totalreclaw_pair with mode "generate" (new) or ' +
          '"import" (has a phrase): it returns a link and a PIN. Give both to the user; they open ' +
          'the link in a browser and create or enter their recovery phrase there, never in chat. When the page says "You\'re all set", try the memory tool again: ' +
          'it works in this chat without a restart. Only if it still returns not_configured, ask ' +
          'the user to fully quit and reopen this app.',
      }),
    }],
    isError: true,
  };
}

/** Response for a tool name with no handler in the active mode. */
export function unknownToolResponse(name: string): ToolResponse {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
    isError: true,
  };
}

/** Response for an uncaught handler error that is neither quota nor auth. */
export function genericErrorResponse(error: unknown): ToolResponse {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify({ error: shortErrorMessage(error) }),
    }],
    isError: true,
  };
}

/**
 * Build the CallTool router. Returns `(name, args) => Promise<ToolResponse>`
 * — the single entry point the server's CallTool handler delegates to.
 */
export function createCallToolHandler(
  deps: DispatchDeps,
): (name: string, args: unknown) => Promise<ToolResponse> {
  return async function dispatchTool(name: string, args: unknown): Promise<ToolResponse> {
    // 1. Removed setup tool — structured error, never surfaces a phrase.
    if (name === 'totalreclaw_setup') return setupRemovedResponse();

    // 2 + 3. Support and pair are reachable in every mode, including
    //         unconfigured (pair is the MCP-only onboarding entry point).
    if (name === 'totalreclaw_support') return deps.handleSupport(args);
    if (name === 'totalreclaw_pair') return deps.handlePair(args);

    // 4. Unconfigured: everything else returns setup guidance.
    let mode = deps.getMode();
    if (mode === 'unconfigured' && deps.tryReload) {
      // The credentials may have been written since startup (e.g. by another
      // client). One stat; activates only if the file changed.
      try {
        await deps.tryReload();
      } catch {
        // Reported by the reload itself; fall through to the envelope.
      }
      mode = deps.getMode();
    }
    if (mode === 'unconfigured') return notConfiguredResponse(deps.getUnusableCredentials?.());

    // 5. Configured dispatch, wrapped in the shared quota → auth → generic funnel.
    try {
      // Status / upgrade / account route first: they hit the relay directly.
      const commonHandler = deps.common[name];
      if (commonHandler) return await commonHandler(args);

      const bundle = await deps.resolveBundle();
      const handler = bundle[name];
      if (!handler) return unknownToolResponse(name);

      const policy = SUBGRAPH_POLICY[name] ?? {};

      if (policy.quotaGuard) {
        try {
          const result = await handler(args);
          if (policy.invalidateCache) deps.onMutate();
          return result;
        } catch (error) {
          if (deps.isQuotaExceededError(error)) return deps.quotaExceededResponse();
          throw error;
        }
      }

      const result = await handler(args);
      if (policy.invalidateCache) deps.onMutate();
      return result;
    } catch (error) {
      if (deps.isQuotaExceededError(error)) return deps.quotaExceededResponse();
      if (deps.isAuthError(error)) return deps.authHintResponse();
      return genericErrorResponse(error);
    }
  };
}
