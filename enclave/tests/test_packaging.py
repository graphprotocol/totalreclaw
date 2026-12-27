from __future__ import annotations

import importlib
import tomllib
from pathlib import Path

import pytest

import totalreclaw_enclave

PYPROJECT = Path(__file__).resolve().parents[1] / "pyproject.toml"
PYTHON_PYPROJECT = PYPROJECT.parents[1] / "python" / "pyproject.toml"


def test_version_matches_pyproject() -> None:
    data = tomllib.loads(PYPROJECT.read_text())
    assert data["project"]["version"] == totalreclaw_enclave.__version__


def test_dependency_pins() -> None:
    deps = tomllib.loads(PYPROJECT.read_text())["project"]["dependencies"]
    assert "mcp>=2.4.1,<3" in deps
    assert "totalreclaw>=2.7.0,<3" in deps


def test_core_range_matches_the_python_client() -> None:
    # A wider range here could resolve a core that the client does not accept.
    def core(path: Path) -> list[str]:
        deps = tomllib.loads(path.read_text())["project"]["dependencies"]
        return [d for d in deps if d.startswith("totalreclaw-core")]

    assert core(PYPROJECT) == core(PYTHON_PYPROJECT)
    assert len(core(PYPROJECT)) == 1


def test_never_uploadable_to_pypi() -> None:
    classifiers = tomllib.loads(PYPROJECT.read_text())["project"]["classifiers"]
    assert "Private :: Do Not Upload" in classifiers


@pytest.mark.parametrize("module", ["mcp.server", "starlette", "uvicorn", "totalreclaw", "totalreclaw_core"])
def test_runtime_dependencies_import(module: str) -> None:
    importlib.import_module(module)
