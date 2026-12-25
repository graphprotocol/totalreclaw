"""An answer that asks first says that nothing happened yet, and a suggested
replacement is told to the user."""
import json
from types import SimpleNamespace

from totalreclaw import forgotten_confirm, pin_confirm
from totalreclaw.hermes import schemas
from totalreclaw.hermes.tools import _gate_response


def test_asks_first_says_nothing_happened():
    starts = {
        "forget": "Nothing was removed yet.",
        "unpin": "Nothing was changed yet.",
        "retype": "Nothing was changed yet.",
        "set_scope": "Nothing was changed yet.",
        "remember": "Nothing was stored yet.",
        "replace": "Nothing was stored yet.",
    }
    for action, start in starts.items():
        out = pin_confirm.confirm_or_notice(action, "id-1", action)
        assert out["message"].startswith(start), action
    assert pin_confirm.confirm_or_notice("replace", "id-1", "x")["stored"] is False
    assert forgotten_confirm.MESSAGE.startswith("Nothing was stored yet.")
    assert forgotten_confirm.MANY_MESSAGE.startswith("Nothing was stored yet.")


def test_a_replacement_is_told_to_the_user():
    match = SimpleNamespace(
        fact_id="old-1", text="User drinks coffee black", kind="near_duplicate",
        similarity=0.9, pinned=False,
    )
    out = json.loads(_gate_response(SimpleNamespace(action="ask", match=match)))
    assert 'replaces="old-1", then tell the user what you replaced.' in out["reason"]
    assert "Tell the user what you replaced." in schemas.REMEMBER["parameters"]["properties"]["replaces"]["description"]
