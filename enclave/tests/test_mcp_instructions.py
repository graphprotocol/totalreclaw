from __future__ import annotations

from totalreclaw_enclave.mcp.instructions import INSTRUCTIONS


def test_instructions_are_short_and_fit_this_server() -> None:
    assert len(INSTRUCTIONS) <= 2_000
    assert "\\\n" not in INSTRUCTIONS
    # Nothing of the local server's set-up: there is no pairing, no command line and no config file here.
    for word in ("npx", "totalreclaw_pair", "TOTALRECLAW_", "PIN", "config"):
        assert word not in INSTRUCTIONS
