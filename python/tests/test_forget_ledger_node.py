"""#1075: a list written by the Node clients (MCP server, plugin) is read here."""
import shutil
from pathlib import Path

from totalreclaw.client import TotalReclaw

FIXTURE = Path(__file__).parents[2] / "tests" / "parity" / "fixtures" / "forget-ledger-node.sealed"


def test_reads_a_list_written_by_the_node_clients(tmp_path, monkeypatch):
    monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
    ledger = TotalReclaw("abandon " * 11 + "about").forget_ledger  # the public test phrase
    shutil.copyfile(FIXTURE, ledger.path)

    entries = ledger.entries()
    assert [e["id"] for e in entries] == ["node-0", "node-1"]
    assert entries[0]["embedding"] == [0.25, -0.5, 1.0]
    assert entries[1]["text"] == "O utilizador vive em Lisbôa \U0001F40B"
    assert not ledger.unreadable
