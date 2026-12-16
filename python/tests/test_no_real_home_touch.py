"""No autouse fixture may resolve a state path under the developer's real home."""
from __future__ import annotations

import os
from pathlib import Path

from tests.conftest import REAL_HOME
from totalreclaw import curated_ledger


def test_curated_ledger_paths_are_not_under_the_real_home():
    fake = Path(os.environ["HOME"]).resolve()
    real = REAL_HOME.resolve()
    assert fake != real
    for name in (curated_ledger._FILE_NAME, curated_ledger._LOCK_NAME):
        path = (curated_ledger._state_dir() / name).resolve()
        assert not path.is_relative_to(real), path
        assert path.is_relative_to(fake)
