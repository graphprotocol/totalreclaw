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


def is_dunder(name: str) -> bool:
    """Python's own `__x__`. A name with one underscore is an export like any other."""
    return name.startswith("__") and name.endswith("__")


def exported() -> list[str]:
    names: list[str] = []
    for name in dir(core):
        value = getattr(core, name)
        if is_dunder(name) or inspect.ismodule(value):
            continue
        names.append(name)
        if inspect.isclass(value):
            names += [f"{name}.{m}" for m in vars(value) if not is_dunder(m)]
    return sorted(names)


def test_pyo3_exports_are_the_frozen_list() -> None:
    frozen = json.loads(LIST.read_text(encoding="utf-8"))["pyo3"]
    now = exported()
    assert sorted(set(now) - set(frozen)) == [], f"new export: add it to {LIST.name}"
    assert sorted(set(frozen) - set(now)) == [], f"gone: remove it from {LIST.name}"
