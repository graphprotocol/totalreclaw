"""PRD-04 F1 / DEP-5 (+ F11): SKILL.md must describe pin behaviour truthfully.

Pinned facts are protected from automatic updates/deletes and rank higher in
recall when relevant; they are NOT injected into every recall (signed-off
F1 design: no "always rank first")."""
from __future__ import annotations

from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[2]
SKILL_MD = _REPO_ROOT / "python" / "src" / "totalreclaw" / "hermes" / "SKILL.md"


def test_skill_md_does_not_claim_pinned_facts_surface_in_every_recall() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "surface in every subsequent recall" not in text
    assert "Automatic extraction never updates or deletes a pinned fact" in text


def test_skill_md_tells_agent_not_to_forget_pinned_memories() -> None:
    text = SKILL_MD.read_text(encoding="utf-8")
    assert "Memories marked `pinned: true` are ones the user chose to protect" in text
    assert "Never forget a pinned memory unless the user asked to forget that specific memory" in text
    assert "ask whether to unpin or remove the old one" in text


def test_forget_only_when_the_user_asks_866() -> None:
    """internal#866: the model forgot a stated fact on its own after the user
    named a different car. Both agent-facing texts say: forget only on request,
    replace on a correction."""
    from totalreclaw.hermes.schemas import FORGET

    skill = SKILL_MD.read_text(encoding="utf-8")
    for text in (FORGET["description"], skill):
        assert "ONLY when the user asks to forget, delete or remove a memory" in text
        assert "NEVER" in text and "replaces=<old fact id>" in text
        assert "unsure" in text and "ask" in text
    # The pinned confirmation rules stay.
    assert "Changing a pinned memory needs the user's yes" in skill
    assert "see confirm_token" in FORGET["description"]
    assert "Forget only what the user named." in FORGET["description"]
    assert "do not forget it in the same turn" in FORGET["description"]
