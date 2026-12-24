"""Only a new fact the user said can remove a fact the user said, on each
automatic path (internal#928)."""
import pytest

from tests.test_auto_supersede_inferred_928 import (  # noqa: F401
    EXISTING_928, FIRST_928, NOTE_928, USER_SAID, FakeJudge, SourceClient,
    _env, _extract, _note, _plugin_state, lifecycle, patch, runner,
)


@pytest.mark.parametrize("source", ["user-inferred", " User-Inferred ", "assistant", "external", "derived", "nonsense", "user"])
def test_which_source_can_remove_what_the_user_said(source):
    removed = source == USER_SAID

    def fresh():
        client = SourceClient()
        return client, client.seed(EXISTING_928, source=USER_SAID)

    for action, text in (("UPDATE", NOTE_928), ("DELETE", "")):
        client, old = fresh()
        _extract(_plugin_state(client), [_note(text, action, old, source=source)])
        assert bool(client.forgotten) is removed, action

    client, old = fresh()
    judge = FakeJudge({(EXISTING_928, FIRST_928): "SUPERSET"})
    with patch.object(runner, "chat_completion", new=judge):
        stored = _extract(_plugin_state(client), [_note(FIRST_928, source=source)])
    assert stored and bool(client.forgotten) is removed

    client, old = fresh()
    assert lifecycle._tombstone_replaced_fact(client, old, "new1", source) is removed
