"""confirm_indexed on a core wheel without the polling defaults.

Issue: https://github.com/graphprotocol/totalreclaw-internal/issues/149

The query and the parser have no local copy: a second implementation of the
V1 + V2 row rules could disagree with core (``totalreclaw.fact_ids``).
"""
from __future__ import annotations

import pytest

from totalreclaw import confirm_indexed as ci


@pytest.fixture
def core_without_defaults(monkeypatch):
    for attr in ("confirm_indexed_default_poll_ms", "confirm_indexed_default_timeout_ms"):
        monkeypatch.delattr(ci._core, attr, raising=False)


def test_default_poll_ms_falls_back(core_without_defaults):
    assert ci._default_poll_ms() == 1_000


def test_default_timeout_ms_falls_back(core_without_defaults):
    assert ci._default_timeout_ms() == 30_000
