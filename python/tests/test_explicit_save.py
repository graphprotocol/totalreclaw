"""The save rules are shared: Hermes uses these functions, not copies."""
from __future__ import annotations

from totalreclaw import explicit_save
from totalreclaw.hermes import tools


def test_hermes_uses_the_shared_rules():
    assert tools._is_likely_agent_self_directive is explicit_save.is_agent_self_directive
    assert tools._copy_is_gone is explicit_save.copy_is_gone
    assert tools._forget_replaced is explicit_save.forget_replaced
    assert tools._NOT_CHECKED is explicit_save.NOT_CHECKED
