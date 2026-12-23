/**
 * Tool gating predicate — the `before_tool_call` hook in index.ts delegates
 * to this module so the logic is testable without standing up a full
 * OpenClaw plugin host.
 *
 * Scope (Phase 3.3 — OpenClaw native integration): the agent-facing memory
 * tools are now the bundled NATIVE tools `memory_search` / `memory_get`
 * (registered via the MemoryPluginCapability in index.ts). The legacy
 * `totalreclaw_*` agent tools were retired in Task 3.2. This gate now
 * blocks the NATIVE memory tools until onboarding state is `active`, so
 * that an unpaired agent receives an actionable non-secret pointer to the
 * CLI pair surface instead of silently seeing "no memories found" from the
 * adapter's fail-soft empty-result path.
 *
 * Why gate the natives rather than rely on adapter fail-soft:
 *   - The adapter's `recall()` closure returns `[]` when `needsSetup`, which
 *     surfaces to the agent as "no memories matched" — indistinguishable
 *     from an empty vault. The gate intercepts BEFORE the tool runs and
 *     returns a blockReason telling the agent exactly how to onboard
 *     (the in-process pair route). Without the gate, a fresh user asking the
 *     agent "what do you remember about me?" gets a confident "nothing"
 *     with no path forward.
 *
 * State machine: `fresh` → `active`. Memory tools are blocked unless state
 * is `active`. The pair surface itself (the CLI pair command, the `/pair/init` HTTP
 * route) is NOT gated — users must be able to start onboarding before
 * their vault is active.
 *
 * This module imports ONLY types + the state resolver. No I/O beyond what
 * `resolveOnboardingState` already does; no network; no env reads.
 */

import type { OnboardingState } from '../fs-helpers.js';

/**
 * Tool names gated on `state=active`. These are the bundled NATIVE memory
 * tools the agent sees after the Phase 2 MemoryPluginCapability registration.
 * Anything NOT in this set is always callable.
 *
 * Keep in sync with the `registerNativeMemory` registration in `index.ts`
 * (the three `api.registerTool` calls with `names: ['memory_search']`,
 * `names: ['memory_get']`, and `names: ['memory_save']`). Gating the write
 * tool too means an unpaired user's explicit "remember X" gets the same
 * actionable pair-me guidance instead of a generic refusal (#499 review).
 */
export const GATED_TOOL_NAMES: readonly string[] = Object.freeze([
  'memory_search',
  'memory_get',
  'memory_save',
  'memory_forget',
]);

export interface GateDecision {
  /** True when the tool call must be blocked. */
  block: boolean;
  /** Non-secret message surfaced to the LLM when `block === true`. */
  blockReason?: string;
}

/**
 * Decide whether a specific tool call should be blocked given the current
 * onboarding state. Does not read any files — caller resolves state first
 * (that lets tests stub state without touching disk).
 */
export function decideToolGate(
  toolName: string | undefined,
  state: OnboardingState | null | undefined,
): GateDecision {
  if (!toolName) return { block: false };
  if (!GATED_TOOL_NAMES.includes(toolName)) return { block: false };
  if (state?.onboardingState === 'active') return { block: false };
  return {
    block: true,
    blockReason:
      'TotalReclaw setup pending — memory_search/memory_get/memory_save/memory_forget are disabled until the user pairs. ' +
      'To pair, GET the in-process route `http://localhost:<gateway-port>/plugin/totalreclaw/pair/init` and give ' +
      'the user the returned url and pin, or ask the user to run `openclaw totalreclaw pair` in their own terminal. ' +
      'The URL opens in a browser (the recovery phrase is generated and encrypted in-browser; it never enters ' +
      'this chat). Once paired, memory tools unlock automatically. Do NOT attempt to generate, ' +
      'display, or relay a recovery phrase yourself.',
  };
}

/**
 * Convenience predicate — useful for tests + documentation.
 */
export function isGatedToolName(toolName: string): boolean {
  return GATED_TOOL_NAMES.includes(toolName);
}
