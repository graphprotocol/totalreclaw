/**
 * TotalReclaw MCP - Billing Status Tool
 *
 * Shows subscription/billing status for the user's account.
 * Queries the relay server's billing endpoint.
 */

import type { ToolContext } from './types.js';
import { STATUS_TOOL_DESCRIPTION } from '../prompts.js';
import { getClientId } from '../client-id.js';
import { getSessionId } from '../session-id.js';
import { NON_CANONICAL_WARNING } from '../subgraph/phrase.js';

const OTHER_ACCOUNT_NOTE =
  'The credentials file names another account address than its key gives. TotalReclaw uses the ' +
  'address of the key; memories saved earlier under the other address are not shown.';

export const statusToolDefinition = {
  name: 'totalreclaw_status',
  description: STATUS_TOOL_DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      wallet_address: {
        type: 'string',
        description: 'Smart Account address (derived from recovery phrase)',
      },
    },
    required: ['wallet_address'],
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
};

export interface BillingFeatures {
  llm_dedup?: boolean;
  custom_extract_interval?: boolean;
  min_extract_interval?: number;
  extraction_interval?: number;
  max_facts_per_extraction?: number;
  max_candidate_pool?: number;
  recall_top_k?: number;
}

export interface BillingStatusResponse {
  tier: string;
  free_writes_used: number;
  free_writes_limit: number;
  expires_at: string | null;
  features?: BillingFeatures;
  /** Pro cap, sent by the relay for Free wallets only (spec: write-quota source of truth §3.3). */
  upgrade_writes_limit?: number;
  /** Pro overshoot allowance (env-configured ops policy, read-only here). */
  write_grace?: number;
  /** Writes left from purchased top-ups. */
  topup_writes_remaining?: number;
}

/** Last raw billing response (for candidate pool caching in index.ts). */
let lastBillingResponse: BillingStatusResponse | null = null;

/**
 * Forget the cached billing response. Called when the running server swaps to
 * a different account (3.6.1 replace without restart): the response belongs to
 * the old account.
 */
export function resetLastBillingResponse(): void {
  lastBillingResponse = null;
}

/** Get the last raw billing response. */
export function getLastBillingResponse(): BillingStatusResponse | null {
  return lastBillingResponse;
}

/**
 * Handle a totalreclaw_status tool call.
 *
 * Fetches billing status from the relay server and formats it for the LLM.
 */
export async function handleStatus(
  ctx: ToolContext,
  args: unknown,
): Promise<{ content: Array<{ type: string; text: string }> }> {
  const serverUrl = ctx.serverUrl ?? '';
  const authKey = ctx.authKeyHex ?? '';
  const input = args as Record<string, unknown>;
  const walletAddress = input?.wallet_address as string;

  if (!walletAddress || typeof walletAddress !== 'string') {
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: 'wallet_address is required',
        }),
      }],
    };
  }

  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/v1/billing/status?wallet_address=${encodeURIComponent(walletAddress)}`;

    const headers: Record<string, string> = {
      'Authorization': `Bearer ${authKey}`,
      'Content-Type': 'application/json',
      'X-TotalReclaw-Client': getClientId(),
    };
    // Forward QA / observability session tag when set — see internal#127.
    const sid = getSessionId();
    if (sid) headers['X-TotalReclaw-Session'] = sid;
    const response = await fetch(url, {
      method: 'GET',
      headers,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            error: `Failed to fetch billing status (HTTP ${response.status})`,
            details: body || response.statusText,
          }),
        }],
      };
    }

    const billingJson = (await response.json()) as BillingStatusResponse;

    // Cache the raw response for candidate pool sizing
    lastBillingResponse = billingJson;

    // Format nicely for the LLM to present
    const tierLabel = billingJson.tier === 'pro' ? 'Pro' : 'Free';
    const usage = `${billingJson.free_writes_used}/${billingJson.free_writes_limit}`;
    const remaining = Math.max(0, billingJson.free_writes_limit - billingJson.free_writes_used);
    // The relay reports the live cap for this tier (tiers.write_quota, synced from Stripe). The counter
    // resets on the 1st of each calendar month. Surface this so the agent
    // doesn't have to guess between "monthly" vs "lifetime" when answering
    // user questions about their cap.
    const quotaPeriod: 'monthly' = 'monthly';
    const expiresLabel = billingJson.expires_at
      ? `Subscription renews: ${new Date(billingJson.expires_at).toLocaleDateString()}`
      : 'No subscription expiry';

    // 3.3.1 (internal#130) — echo the SA / scope address back to the
    // agent so the user can see it pre-write. The MCP tool already takes
    // wallet_address as a required input (the SA is derived deterministically
    // from the mnemonic and passed in by the host); surfacing it here makes
    // it visible in the tool response without the user needing to ask
    // separately.
    const formatted = [
      `Tier: ${tierLabel}`,
      `Smart Account: ${walletAddress}`,
      `Memories used this month: ${usage}`,
      `Remaining this month: ${remaining}`,
      // Free wallets learn the Pro cap from the relay, never a hardcoded figure.
      ...(billingJson.tier !== 'pro' && typeof billingJson.upgrade_writes_limit === 'number'
        ? [`Pro: ${billingJson.upgrade_writes_limit.toLocaleString('en-US')} memories/month`]
        : []),
      `Quota resets: 1st of each month`,
      expiresLabel,
      ...(ctx.phraseWarnings?.length ? [`Warning: ${NON_CANONICAL_WARNING}`] : []),
      ...(ctx.fileNamesOtherAccount ? [`Note: ${OTHER_ACCOUNT_NOTE}`] : []),
    ].join('\n');

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          tier: billingJson.tier,
          writes_used: billingJson.free_writes_used,
          writes_limit: billingJson.free_writes_limit,
          // Back-compat aliases (the counters apply to any tier, not just Free).
          free_writes_used: billingJson.free_writes_used,
          free_writes_limit: billingJson.free_writes_limit,
          remaining_writes: remaining,
          quota_period: quotaPeriod,
          expires_at: billingJson.expires_at,
          scope_address: walletAddress,
          ...(ctx.phraseWarnings?.length ? { warnings: ctx.phraseWarnings } : {}),
          ...(ctx.fileNamesOtherAccount ? { note: OTHER_ACCOUNT_NOTE } : {}),
          ...(typeof billingJson.upgrade_writes_limit === 'number'
            ? { upgrade_writes_limit: billingJson.upgrade_writes_limit }
            : {}),
          ...(typeof billingJson.write_grace === 'number'
            ? { write_grace: billingJson.write_grace }
            : {}),
          ...(typeof billingJson.topup_writes_remaining === 'number'
            ? { topup_writes_remaining: billingJson.topup_writes_remaining }
            : {}),
          formatted,
        }),
      }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          error: `Failed to check billing status: ${message}`,
        }),
      }],
    };
  }
}
