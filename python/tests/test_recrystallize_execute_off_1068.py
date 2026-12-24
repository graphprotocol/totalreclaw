"""#1068: the backfill command line does not write."""
from __future__ import annotations

import asyncio
import logging

from totalreclaw.crystals import recrystallize as rec


def test_execute_is_refused_before_anything_else(monkeypatch, caplog):
    async def never(*_a, **_k):
        raise AssertionError("the tool went on")

    monkeypatch.setattr(rec, "plan_recrystallize", never)
    monkeypatch.setattr(rec, "execute_recrystallize", never)
    monkeypatch.setattr(rec, "_recovery_phrase_from_env", lambda _v: never())
    args = rec.build_arg_parser().parse_args(
        ["--execute", "--write-side-fix-confirmed", "--yes"]
    )
    caplog.set_level(logging.ERROR)

    assert asyncio.run(rec._main_async(args)) == 2
    assert "https://github.com/graphprotocol/totalreclaw/issues/1068" in caplog.text
