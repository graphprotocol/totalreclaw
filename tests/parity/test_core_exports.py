"""The names the PyO3 build of core exports, against a frozen list.

A new export fails here until it is added to the list, so that it is seen in
review: the name check (scripts/check-unkeyed-names.py) cannot see an unkeyed
function that comes back under a new name.
"""
from __future__ import annotations

import inspect
import json
from pathlib import Path

import totalreclaw_core as core

LIST = Path(__file__).parent / "fixtures" / "core-exports.json"


def exported() -> list[str]:
    names: list[str] = []
    for name in dir(core):
        value = getattr(core, name)
        if name.startswith("_") or inspect.ismodule(value):
            continue
        names.append(name)
        if inspect.isclass(value):
            names += [f"{name}.{m}" for m in vars(value) if not m.startswith("_")]
    return sorted(names)


def test_pyo3_exports_are_the_frozen_list() -> None:
    frozen = json.loads(LIST.read_text(encoding="utf-8"))["pyo3"]
    now = exported()
    assert sorted(set(now) - set(frozen)) == [], f"new export: add it to {LIST.name}"
    assert sorted(set(frozen) - set(now)) == [], f"gone: remove it from {LIST.name}"
