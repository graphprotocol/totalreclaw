/**
 * Import plan gate (graphprotocol/totalreclaw#911): import is a Pro feature
 * on the managed service.
 *
 * Thin adapter over `@totalreclaw/core` `importTierGate`. When the installed
 * core predates the gate it runs {@link importTierGateLocal}, which follows the
 * same rules. Both are pinned by `tests/parity/fixtures/import-gate-v1.json`
 * (see `import-gate.test.ts`).
 *
 * Rules (`rust/totalreclaw-core/src/import_gate.rs`):
 *   - self-hosted server: allowed (`self_hosted`);
 *   - managed service, tier `pro` (trimmed, lowercased): allowed (`pro`);
 *   - managed service, any other tier: blocked (`import_is_pro_only`);
 *   - managed service, tier unknown (billing check failed or empty tier):
 *     blocked (`tier_unknown`). Fail closed.
 */
import { createRequire } from 'node:module';

export type ImportGateReason = 'self_hosted' | 'pro' | 'import_is_pro_only' | 'tier_unknown';

export interface ImportGateDecision {
  allowed: boolean;
  reason: ImportGateReason;
  /** Normalized tier, set only for `import_is_pro_only`. */
  tier?: string;
}

type CoreImportGate = (managed: boolean, tier: string | null | undefined) => string;

const requireWasm = createRequire(import.meta.url);
let _coreGate: CoreImportGate | null | undefined;

function resolveCoreGate(): CoreImportGate | null {
  if (_coreGate !== undefined) return _coreGate;
  try {
    const core = requireWasm('@totalreclaw/core') as Record<string, unknown>;
    if (typeof core.importTierGate === 'function') {
      _coreGate = core.importTierGate as CoreImportGate;
      return _coreGate;
    }
  } catch {
    // Core not installed / unloadable: use the local rules.
  }
  _coreGate = null;
  return _coreGate;
}

/** Local copy of core `import_tier_gate`, for cores that predate it. */
export function importTierGateLocal(managed: boolean, tier: string | null | undefined): ImportGateDecision {
  if (!managed) return { allowed: true, reason: 'self_hosted' };
  const normalized = (tier ?? '').trim().toLowerCase();
  if (!normalized) return { allowed: false, reason: 'tier_unknown' };
  if (normalized === 'pro') return { allowed: true, reason: 'pro' };
  return { allowed: false, reason: 'import_is_pro_only', tier: normalized };
}

/**
 * Decide whether an import may start. `tier` is the relay's billing tier, or
 * `null` when the billing check failed.
 */
export function importTierGate(managed: boolean, tier: string | null | undefined): ImportGateDecision {
  const core = resolveCoreGate();
  if (core) return JSON.parse(core(managed, tier ?? undefined)) as ImportGateDecision;
  return importTierGateLocal(managed, tier);
}

/** User-facing text for a blocked import (CLI surface: `openclaw totalreclaw upgrade`). */
export function importGateBlockedMessage(decision: ImportGateDecision): string {
  if (decision.reason === 'tier_unknown') {
    return (
      'TotalReclaw could not check your plan right now, so the import did not start. ' +
      'Import is a Pro feature. Try again in a minute. Nothing was extracted or stored.'
    );
  }
  return (
    'Importing your AI memory history is a Pro feature. Upgrade to Pro to run it: ' +
    'run `openclaw totalreclaw upgrade` on the gateway host for a checkout link. ' +
    'Nothing was extracted or stored.'
  );
}

export const __testing = {
  resetCoreGate(value?: CoreImportGate | null): void {
    _coreGate = value;
  },
};
