"""Writes forget-ledger-python.sealed with the Python client (#934).

The public BIP-39 test phrase. Run from this folder:
    TOTALRECLAW_STATE_DIR=$(mktemp -d) python generate-forget-ledger-python.py
"""
import shutil
from pathlib import Path

from totalreclaw.client import TotalReclaw

ledger = TotalReclaw("abandon " * 11 + "about").forget_ledger
ledger.record("py-0", "User wants to get a scuba diving certification", [0.25, -0.5, 1.0])
ledger.record("py-1", "O utilizador vive em Lisb\u00f4a \U0001F40B")
shutil.copyfile(ledger.path, Path(__file__).with_name("forget-ledger-python.sealed"))
print(ledger.path.name)
