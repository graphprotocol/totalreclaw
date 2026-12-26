"""No autouse fixture or test may resolve a state path under the developer's
real ``~/.totalreclaw`` (the curated ledger, the import-state dir)."""
from __future__ import annotations

import os
from pathlib import Path

from tests.conftest import REAL_HOME, STATE_DIR_CALLS, _real_state_root
from totalreclaw import curated_ledger
from totalreclaw.imports import state as import_state


def test_curated_ledger_state_dir_calls_are_not_under_the_real_home():
    curated_ledger._state_dir()  # at least one call in this test's own HOME
    assert STATE_DIR_CALLS
    real = _real_state_root()
    bad = [p for _, p in STATE_DIR_CALLS if Path(p).resolve().is_relative_to(real)]
    assert not bad, sorted(set(bad))[:3]
    assert Path(os.environ["HOME"]).resolve() != REAL_HOME.resolve()


def test_import_state_dir_is_not_under_the_real_home():
    assert not Path(import_state.IMPORT_STATE_DIR).resolve().is_relative_to(_real_state_root())


def test_no_real_home_when_a_test_clears_the_environment(monkeypatch):
    fake = Path(os.environ["HOME"]).resolve()
    monkeypatch.delenv("HOME")
    assert Path.home().resolve() == Path(os.path.expanduser("~")).resolve() == fake
    assert fake != REAL_HOME.resolve()
