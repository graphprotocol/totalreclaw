"""Every summary prompt leaves out talk about this memory, and only this one."""

import ast
import inspect

from totalreclaw.agent import debrief
from totalreclaw.imports import engine

SENTENCE = (
    "Pinning a memory, allowing this memory in a chat, the rules for deleting from it "
    "and how it works are memory work too. Work on another product's memory, on pinning "
    "or on deletion rules stays in."
)


def _one_line(text):
    return " ".join(text.split())


def test_the_session_prompts_have_the_sentence():
    for name in ("DEBRIEF_SYSTEM_PROMPT", "CRYSTAL_SYSTEM_PROMPT_CHAT", "CRYSTAL_SYSTEM_PROMPT_CODING"):
        assert SENTENCE in _one_line(getattr(debrief, name)), name


def test_the_import_summary_prompt_has_the_sentence():
    literals = (
        node.value
        for node in ast.walk(ast.parse(inspect.getsource(engine)))
        if isinstance(node, ast.Constant) and isinstance(node.value, str)
    )
    assert any(SENTENCE in _one_line(text) for text in literals)
