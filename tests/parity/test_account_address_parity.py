"""The Smart Account address of an owner -- PyO3 leg.

Fixture ``tests/parity/fixtures/account-address-v1.json``. Siblings:
``rust/totalreclaw-core/tests/account_address_parity.rs`` (Rust) and
``tests/parity/account-address-parity.test.ts`` (WASM).

Run (CI ``python-tests`` job, local core wheel installed)::

    cd python && python -m pytest ../tests/parity/test_account_address_parity.py -v
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import totalreclaw_core as core

FX = json.loads((Path(__file__).parent / "fixtures" / "account-address-v1.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("v", FX["vectors"], ids=lambda v: v["owner"])
def test_addresses_match_the_chain(v):
    assert core.smart_account_address(v["owner"]) == v["smart_account"]
    assert core.smart_account_address("0x" + v["owner"][2:].lower()) == v["smart_account"]


@pytest.mark.parametrize("owner", FX["invalid_owners"])
def test_what_is_not_an_address_is_refused(owner):
    with pytest.raises(ValueError, match=re.escape(FX["error"])):
        core.smart_account_address(owner)
