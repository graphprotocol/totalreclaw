"""Import plan gate (#911): core ``import_tier_gate`` and its Python fallback.

Both paths must match ``tests/parity/fixtures/import-gate-v1.json``.
"""
import json
from pathlib import Path

import pytest

from totalreclaw import import_gate

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[2] / "tests" / "parity" / "fixtures" / "import-gate-v1.json").read_text()
)
CASES = FIXTURE["cases"]


def test_fixture_shape():
    assert FIXTURE["version"] == 1
    assert len(CASES) >= 5


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_python_fallback_matches_fixture(case):
    assert import_gate._py_import_tier_gate(case["managed"], case["tier"]) == json.loads(case["expected"])


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_core_matches_fixture_byte_for_byte(case):
    core = pytest.importorskip("totalreclaw_core")
    fn = getattr(core, "import_tier_gate", None)
    if fn is None:
        pytest.skip("installed totalreclaw_core predates import_tier_gate")
    assert fn(case["managed"], case["tier"]) == case["expected"]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_adapter_matches_fixture(case):
    assert import_gate.import_tier_gate(case["managed"], case["tier"]) == json.loads(case["expected"])


def test_adapter_uses_fallback_without_core_function(monkeypatch):
    class OldCore:  # a wheel that predates the gate
        pass

    monkeypatch.setattr(import_gate, "_core", lambda: OldCore())
    assert import_gate.import_tier_gate(True, "free") == {
        "allowed": False, "reason": "import_is_pro_only", "tier": "free",
    }
    assert import_gate.import_tier_gate(True, None) == {"allowed": False, "reason": "tier_unknown"}
