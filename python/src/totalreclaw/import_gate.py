"""Import plan gate: import is a Pro feature on the managed service (#911).

Thin adapter over core ``import_tier_gate``. When the installed
``totalreclaw_core`` wheel predates the gate, :func:`import_tier_gate` runs
:func:`_py_import_tier_gate`, which follows the same rules. Both are pinned by
``tests/parity/fixtures/import-gate-v1.json``.

Rules (see ``rust/totalreclaw-core/src/import_gate.rs``):

- self-hosted server: allowed (``self_hosted``);
- managed service, tier ``pro`` (trimmed, lowercased): allowed (``pro``);
- managed service, any other tier: blocked (``import_is_pro_only``);
- managed service, tier unknown (billing check failed or empty tier):
  blocked (``tier_unknown``). Fail closed.
"""
from __future__ import annotations

import json
from typing import Any, Dict, Optional

#: Reason codes, as core emits them.
REASON_SELF_HOSTED = "self_hosted"
REASON_PRO = "pro"
REASON_PRO_ONLY = "import_is_pro_only"
REASON_TIER_UNKNOWN = "tier_unknown"


def _core() -> Any:
    try:
        import totalreclaw_core  # type: ignore[import-not-found]
    except Exception:  # pragma: no cover - core is a hard dependency
        return None
    return totalreclaw_core


def _py_import_tier_gate(managed: bool, tier: Optional[str]) -> Dict[str, Any]:
    """Local copy of core ``import_tier_gate`` for older core wheels."""
    if not managed:
        return {"allowed": True, "reason": REASON_SELF_HOSTED}
    normalized = (tier or "").strip().lower()
    if not normalized:
        return {"allowed": False, "reason": REASON_TIER_UNKNOWN}
    if normalized == "pro":
        return {"allowed": True, "reason": REASON_PRO}
    return {"allowed": False, "reason": REASON_PRO_ONLY, "tier": normalized}


def import_tier_gate(managed: bool, tier: Optional[str]) -> Dict[str, Any]:
    """Decide whether an import may start.

    ``tier`` is the relay's billing tier, or ``None`` when the billing check
    failed. Returns ``{"allowed": bool, "reason": str}`` plus ``"tier"`` for
    ``import_is_pro_only``.
    """
    core = _core()
    fn = getattr(core, "import_tier_gate", None) if core else None
    if fn is not None:
        return json.loads(fn(bool(managed), tier))
    return _py_import_tier_gate(bool(managed), tier)
