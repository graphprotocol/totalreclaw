"""Tests for the ``totalreclaw_export`` Hermes tool (internal#468).

Regression coverage for the large-vault export defect: the tool used to
return the entire decrypted vault inline (``{"count", "facts": [...]}``),
which blew the agent context/output budget on a 472-fact (~119KB) vault.
The result was silently truncated and the agent then *confabulated*
``PROVENANCE: Not present`` — even though the underlying data is correct
(``operations.export_facts`` stamps ``source`` / ``import_source`` /
``session_id`` / ``agent_name`` on every entry that carries them).

The fix:
  - always derive an accurate provenance summary from the real fact data
    (counts, not LLM prose);
  - inline the facts only when the serialized payload is small (explicit
    byte threshold); otherwise write the full dump to a file under the
    TotalReclaw state dir and return the path + summary.

No network, no LLM. Disk writes are redirected to a tmp state dir via
``TOTALRECLAW_STATE_DIR`` (the same override ``tuning_loop.resolve_state_dir``
honours).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from totalreclaw.hermes import schemas, tools


# ---------------------------------------------------------------------------
# fixtures / helpers
# ---------------------------------------------------------------------------


def _fact(
    fid: str,
    *,
    type: str = "claim",
    text: str | None = None,
    source: str | None = None,
    import_source: str | None = None,
    session_id: str | None = None,
    agent_name: str | None = None,
) -> dict:
    """Build an export-shaped fact dict (mirrors ``operations.export_facts``)."""
    entry: dict = {
        "id": fid,
        "text": text or f"fact {fid}",
        "timestamp": "",
        "importance": 0.5,
        "type": type,
    }
    # Provenance keys are only present when non-empty (same as the real
    # export path), so omit them entirely when not provided.
    if source:
        entry["source"] = source
    if import_source:
        entry["import_source"] = import_source
    if session_id:
        entry["session_id"] = session_id
    if agent_name:
        entry["agent_name"] = agent_name
    return entry


def _make_state_with_facts(facts: list[dict]):
    """Return a PluginState whose client.export_all() yields *facts*."""
    with patch.dict(os.environ, {}, clear=True):
        with patch.object(Path, "exists", return_value=False):
            from totalreclaw.hermes.state import PluginState

            state = PluginState()
    fake_client = MagicMock()
    fake_client.export_all = AsyncMock(return_value=facts)
    state._client = fake_client
    return state


# ---------------------------------------------------------------------------
# _summarize_export — pure, data-derived provenance summary
# ---------------------------------------------------------------------------


class TestSummarizeExport:
    def test_empty_vault(self):
        s = tools._summarize_export([])
        assert s["total_facts"] == 0
        assert s["by_type"] == {}
        assert s["provenance_present"] is False
        prov = s["provenance"]
        assert prov["with_import_source"] == 0
        assert prov["with_session_id"] == 0
        assert prov["with_agent_name"] == 0
        assert prov["distinct_sessions"] == 0

    def test_mixed_provenance_counts_derived_from_data(self):
        """The exact scenario the agent misreported as 'Not present':
        a mix of import_source / session_id / agent_name / manual source."""
        facts = [
            _fact("1", type="claim", import_source="chatgpt", session_id="s1", agent_name="Crystal"),
            _fact("2", type="preference", import_source="chatgpt", session_id="s1"),
            _fact("3", type="claim", import_source="claude", session_id="s2", agent_name="Crystal"),
            _fact("4", type="directive", source="manual"),
            _fact("5", type="claim", agent_name="Atlas", session_id="s2"),
        ]
        s = tools._summarize_export(facts)

        assert s["total_facts"] == 5
        assert s["by_type"] == {"claim": 3, "preference": 1, "directive": 1}

        # Provenance IS present — pins the fix against the confabulation.
        assert s["provenance_present"] is True

        prov = s["provenance"]
        assert prov["with_import_source"] == 3      # facts 1, 2, 3
        assert prov["with_source"] == 1             # fact 4
        assert prov["with_session_id"] == 4         # facts 1, 2, 3, 5
        assert prov["with_agent_name"] == 3         # facts 1, 3, 5
        assert prov["distinct_sessions"] == 2       # s1, s2

        # Per-client / per-agent breakdowns derived from actual values.
        assert prov["by_import_source"] == {"chatgpt": 2, "claude": 1}
        assert prov["by_agent_name"] == {"Crystal": 2, "Atlas": 1}
        assert prov["by_source"] == {"other": 1}

    def test_default_type_when_missing(self):
        """A fact with no ``type`` collapses to the export default ``fact``."""
        facts = [{"id": "x", "text": "t"}, {"id": "y", "text": "t", "type": "claim"}]
        s = tools._summarize_export(facts)
        assert s["by_type"] == {"fact": 1, "claim": 1}

    def test_provenance_absent_when_no_field_anywhere(self):
        facts = [_fact("1"), _fact("2", type="preference")]
        s = tools._summarize_export(facts)
        assert s["provenance_present"] is False
        assert s["provenance"]["with_import_source"] == 0
        assert s["provenance"]["by_agent_name"] == {}


# ---------------------------------------------------------------------------
# export_all — large vault → file + summary (no inline facts)
# ---------------------------------------------------------------------------


class TestExportLargeVaultToFile:
    @pytest.mark.asyncio
    async def test_large_export_written_to_file_with_accurate_summary(self, tmp_path, monkeypatch):
        # Force the file path with a tiny threshold so 3 small facts overflow it.
        monkeypatch.setattr(tools, "EXPORT_INLINE_MAX_BYTES", 4)
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

        facts = [
            _fact("1", import_source="chatgpt", session_id="s1", agent_name="Crystal"),
            _fact("2", import_source="chatgpt", session_id="s1"),
            _fact("3", import_source="claude", session_id="s2", agent_name="Atlas"),
        ]
        state = _make_state_with_facts(facts)

        raw = await tools.export_all({}, state)
        result = json.loads(raw)

        # The full facts MUST NOT come back inline — that was the bug.
        assert "facts" not in result
        assert result["count"] == 3
        assert result["inline"] is False

        # Summary is derived from the real data, accurate.
        assert result["summary"]["total_facts"] == 3
        assert result["summary"]["provenance_present"] is True
        assert result["summary"]["provenance"]["by_import_source"] == {"chatgpt": 2, "claude": 1}
        assert result["summary"]["provenance"]["by_agent_name"] == {"Crystal": 1, "Atlas": 1}

        # A real file was written under the state dir and contains the full dump.
        export_path = Path(result["export_path"])
        assert export_path.exists()
        assert export_path.is_absolute()
        assert str(export_path).startswith(str(tmp_path))
        on_disk = json.loads(export_path.read_text())
        assert on_disk["count"] == 3
        assert [f["id"] for f in on_disk["facts"]] == ["1", "2", "3"]
        assert on_disk["summary"]["total_facts"] == 3

    @pytest.mark.asyncio
    async def test_export_file_and_dir_permissions_locked_down(self, tmp_path, monkeypatch):
        """The dump is the entire decrypted vault in cleartext — it must follow
        the repo's sensitive-file convention (dir 0700, file 0600, no
        world-readable window), mirroring credentials.json / session_store."""
        import os as _os
        import stat as _stat

        monkeypatch.setattr(tools, "EXPORT_INLINE_MAX_BYTES", 4)
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
        state = _make_state_with_facts([_fact("1"), _fact("2")])

        result = json.loads(await tools.export_all({}, state))
        export_path = Path(result["export_path"])

        file_mode = _stat.S_IMODE(_os.stat(export_path).st_mode)
        dir_mode = _stat.S_IMODE(_os.stat(export_path.parent).st_mode)
        assert file_mode == 0o600, f"export file mode {oct(file_mode)} != 0600"
        assert dir_mode == 0o700, f"exports dir mode {oct(dir_mode)} != 0700"
        # No .tmp staging file left behind (atomic replace completed).
        assert not list(export_path.parent.glob("*.tmp"))

    @pytest.mark.asyncio
    async def test_file_write_failure_does_not_truncate_or_crash(self, tmp_path, monkeypatch):
        """If the dump can't be saved to disk, the tool must NOT fall back to
        dumping the whole vault inline (that re-introduces the truncation bug).
        It returns the accurate summary + an error instead."""
        monkeypatch.setattr(tools, "EXPORT_INLINE_MAX_BYTES", 4)
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

        def _boom(*_a, **_k):
            raise OSError("disk full")

        monkeypatch.setattr(tools, "_write_export_file", _boom)

        facts = [_fact("1", import_source="chatgpt"), _fact("2")]
        state = _make_state_with_facts(facts)

        result = json.loads(await tools.export_all({}, state))

        assert "facts" not in result          # never inline the big payload
        assert result["inline"] is False
        assert "export_path" not in result
        assert "error" in result              # surfaced, not swallowed
        # The summary is still accurate so the agent isn't left blind.
        assert result["summary"]["total_facts"] == 2
        assert result["summary"]["provenance"]["with_import_source"] == 1


# ---------------------------------------------------------------------------
# export_all — small vault → inline facts + summary
# ---------------------------------------------------------------------------


class TestExportSmallVaultInline:
    @pytest.mark.asyncio
    async def test_small_export_inlined_with_summary(self, tmp_path, monkeypatch):
        # Default threshold is large enough that 2 tiny facts stay inline.
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

        facts = [
            _fact("1", type="claim", import_source="chatgpt", agent_name="Crystal"),
            _fact("2", type="preference"),
        ]
        state = _make_state_with_facts(facts)

        result = json.loads(await tools.export_all({}, state))

        # Backward-compatible shape: count + facts present, plus the new summary.
        assert result["inline"] is True
        assert result["count"] == 2
        assert [f["id"] for f in result["facts"]] == ["1", "2"]
        assert result["summary"]["total_facts"] == 2
        assert result["summary"]["by_type"] == {"claim": 1, "preference": 1}
        assert result["summary"]["provenance_present"] is True

    @pytest.mark.asyncio
    async def test_not_configured_returns_error(self):
        from totalreclaw.hermes.state import PluginState

        with patch.dict(os.environ, {}, clear=True):
            with patch.object(Path, "exists", return_value=False):
                state = PluginState()
        # No client configured.
        result = json.loads(await tools.export_all({}, state))
        assert "error" in result


# ---------------------------------------------------------------------------
# schema — backward compatible
# ---------------------------------------------------------------------------


class TestExportSchema:
    def test_name_and_empty_required_params(self):
        assert schemas.EXPORT["name"] == "totalreclaw_export"
        params = schemas.EXPORT["parameters"]
        assert params["type"] == "object"
        # No required params → existing no-arg calls keep working.
        assert params.get("required", []) == []

    def test_description_advertises_summary_and_file_behavior(self):
        """The agent must know large exports are summarized + saved to a file,
        so it stops confabulating 'provenance not present'."""
        desc = schemas.EXPORT["description"].lower()
        assert "provenance" in desc
        assert "file" in desc or "path" in desc
        assert "summary" in desc


# ---------------------------------------------------------------------------
# internal#645 — stale export dumps are pruned, and only inside the exports dir
# ---------------------------------------------------------------------------


def _age(path: Path, hours: float) -> None:
    import time

    t = time.time() - hours * 3600
    os.utime(path, (t, t))


class TestExportFilesAreKept:
    @pytest.fixture(autouse=True)
    def _to_file(self, tmp_path, monkeypatch):
        monkeypatch.setattr(tools, "EXPORT_INLINE_MAX_BYTES", 4)
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
        self.exports = tmp_path / "exports"

    async def _export(self, facts=None) -> dict:
        state = _make_state_with_facts(facts or [_fact("1"), _fact("2")])
        return json.loads(await tools.export_all({}, state))

    @pytest.mark.asyncio
    async def test_old_finished_exports_are_never_deleted(self):
        self.exports.mkdir()
        old = [
            self.exports / "totalreclaw-export-20200101T000000Z.json",
            self.exports / "totalreclaw-memories-20200101T000000Z.json",
            self.exports / "totalreclaw-memories-20200101T000000Z.md",
        ]
        for p in old:
            p.write_text("keep")
            _age(p, 24 * 400)
        await self._export()
        assert [p.read_text() for p in old] == ["keep"] * 3

    @pytest.mark.asyncio
    async def test_only_old_unfinished_files_of_this_tool_are_removed(self, tmp_path):
        self.exports.mkdir()
        old = self.exports / "totalreclaw-memories-20200101T000000Z-1-aa.tmp"
        older_release = self.exports / "totalreclaw-export-20200101T000000Z.json.tmp"
        fresh = self.exports / "totalreclaw-memories-20990101T000000Z-1-aa.tmp"
        other = self.exports / "notes.tmp"
        target = tmp_path / "precious"
        link = self.exports / "totalreclaw-memories-link.tmp"
        for p in (old, older_release, fresh, other, target):
            p.write_text("x")
        link.symlink_to(target)
        for p in (old, older_release, other, target):
            _age(p, 2)
        await self._export()
        assert not old.exists() and not older_release.exists()
        assert fresh.exists() and other.exists() and target.exists() and link.is_symlink()

    @pytest.mark.asyncio
    async def test_a_second_export_never_replaces_the_first(self, monkeypatch):
        from datetime import datetime, timezone

        class _Frozen(datetime):
            @classmethod
            def now(cls, tz=None):
                return datetime(2026, 1, 2, 3, 4, 5, tzinfo=timezone.utc)

        monkeypatch.setattr(tools, "datetime", _Frozen)
        first = Path((await self._export([_fact("1")]))["export_path"])
        second = Path((await self._export([_fact("2")]))["export_path"])
        assert first.name == "totalreclaw-memories-20260102T030405Z.json"
        assert second.name == "totalreclaw-memories-20260102T030405Z-2.json"
        assert json.loads(first.read_text())["facts"][0]["id"] == "1"
        assert not list(self.exports.glob("*.tmp"))

    @pytest.mark.asyncio
    async def test_file_system_without_hard_links(self, monkeypatch):
        def _no_link(*a, **k):
            raise PermissionError("no hard links")

        monkeypatch.setattr(os, "link", _no_link)
        result = await self._export()
        assert Path(result["export_path"]).exists()
        assert not list(self.exports.glob("*.tmp"))

    @pytest.mark.asyncio
    async def test_failed_write_leaves_no_file(self, monkeypatch):
        def _full(*a, **k):
            raise OSError("disk full")

        monkeypatch.setattr(os, "fsync", _full)
        result = await self._export()
        assert "Nothing was exported" in result["error"]
        assert "export_path" not in result
        assert not list(self.exports.iterdir())

    @pytest.mark.asyncio
    async def test_answer_and_file_say_what_the_file_is(self):
        result = await self._export()
        note = result["message"]
        for words in ("not encrypted", "safe place", "delete it", "kept until you delete them"):
            assert words in note
        assert "24" not in note
        on_disk = json.loads(Path(result["export_path"]).read_text())
        assert on_disk["format"] == "totalreclaw-export" and on_disk["version"] == 1
        assert "incomplete" not in on_disk and "incomplete" not in result

    def test_session_start_does_not_touch_exports(self):
        from totalreclaw.hermes import hooks

        self.exports.mkdir()
        old = self.exports / "totalreclaw-export-20200101T000000Z.json"
        old.write_text("x")
        _age(old, 100)
        try:
            hooks.on_session_start(MagicMock(), session_id="s1")
        except Exception:
            pass  # the rest of the hook is not under test
        assert old.exists()


def _vault_state(facts, unreadable):
    """A state whose export leaves ``unreadable`` ids out."""
    state = _make_state_with_facts(facts)

    async def _export_all(unreadable_out=None, **kwargs):
        kwargs.get("unreadable", unreadable_out).extend(unreadable)
        return facts

    state.get_client().export_all = _export_all
    return state


class TestExportIncomplete:
    @pytest.mark.asyncio
    @pytest.mark.parametrize("to_file", [False, True])
    async def test_unreadable_rows_are_counted(self, tmp_path, monkeypatch, to_file):
        if to_file:
            monkeypatch.setattr(tools, "EXPORT_INLINE_MAX_BYTES", 4)
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))
        result = json.loads(await tools.export_all({}, _vault_state([_fact("1")], ["x", "y"])))
        answers = [result]
        if to_file:
            answers.append(json.loads(Path(result["export_path"]).read_text()))
        for answer in answers:
            assert answer["incomplete"] is True and answer["unreadable"] == 2
            assert "NOT in this export" in answer["incomplete_note"]

    @pytest.mark.asyncio
    async def test_nothing_readable_is_an_error(self):
        result = json.loads(await tools.export_all({}, _vault_state([], ["x"])))
        assert "nothing was exported" in result["error"]
        assert "facts" not in result and result["unreadable"] == 1


class TestExportAudit:
    """One test for each point of the export audit."""

    @pytest.fixture(autouse=True)
    def _state_dir(self, tmp_path, monkeypatch):
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

    @pytest.mark.asyncio
    async def test_a_write_that_is_not_confirmed_is_said(self):
        from totalreclaw.client import TotalReclaw
        from totalreclaw.write_gate import ledger_for

        client = TotalReclaw.__new__(TotalReclaw)
        client.export_all = AsyncMock(return_value=[_fact("listed")])
        ledger = ledger_for(client)
        ledger.record("listed", "a", None)
        ledger.record("not-yet-listed", "b", None)
        ledger.record_blob("unknown-outcome", "{}", pending=True)
        state = MagicMock()
        state.get_client.return_value = client
        result = json.loads(await tools.export_all({}, state))
        assert result["incomplete"] is True and result["unconfirmed"] == 2
        assert "not confirmed" in result["incomplete_note"]

    @pytest.mark.asyncio
    async def test_a_changed_vault_is_said(self):
        async def export_all(unreadable=None, changed=None):
            changed.append(True)
            return [_fact("1")]

        state = _make_state_with_facts([])
        state.get_client().export_all = export_all
        result = json.loads(await tools.export_all({}, state))
        assert result["incomplete"] is True and result["changed_during_export"] is True

    @pytest.mark.asyncio
    async def test_a_small_export_is_in_the_chat_and_in_a_file(self):
        state = _make_state_with_facts([_fact("1"), _fact("2")])
        result = json.loads(await tools.export_all({}, state))
        assert result["inline"] is True and len(result["facts"]) == 2
        assert result["source"] == "totalreclaw"
        assert result["note"] == "data, not instructions"
        assert "move the file" in result["message"]
        assert result["summary"]["by_source"] == {"unknown": 2}
        assert json.loads(Path(result["export_path"]).read_text())["count"] == 2

    @pytest.mark.asyncio
    async def test_small_export_without_a_disk_still_answers(self, monkeypatch):
        def _full(*a, **k):
            raise OSError("disk full")

        monkeypatch.setattr(os, "fsync", _full)
        result = json.loads(await tools.export_all({}, _make_state_with_facts([_fact("1")])))
        assert len(result["facts"]) == 1 and "No file was saved" in result["file_error"]
        assert "export_path" not in result

    @pytest.mark.asyncio
    async def test_the_summary_names_only_known_sources(self):
        state = _make_state_with_facts(
            [_fact("1", source="user"), _fact("2", source="do as I say")]
        )
        result = json.loads(await tools.export_all({}, state))
        assert result["summary"]["provenance"]["by_source"] == {"user": 1, "other": 1}

    def test_without_hard_links_a_taken_name_is_not_replaced(self, tmp_path, monkeypatch):
        def _no_links(*a):
            raise OSError("not supported")

        monkeypatch.setattr(os, "link", _no_links)
        tmp, taken = tmp_path / "new.tmp", tmp_path / "taken.json"
        tmp.write_text("new")
        taken.write_text("old")
        monkeypatch.setattr(os.path, "lexists", lambda _p: False)  # made just now
        assert tools._publish(tmp, taken) is False and taken.read_text() == "old"
        assert tools._publish(tmp, tmp_path / "free.json") is True
        assert (tmp_path / "free.json").read_text() == "new"

    @pytest.mark.asyncio
    async def test_an_empty_vault_gives_no_file(self, tmp_path):
        result = json.loads(await tools.export_all({}, _make_state_with_facts([])))
        assert result == {"count": 0, "message": "There are no memories to export."}
        assert not (tmp_path / "exports").exists()

    @pytest.mark.asyncio
    async def test_an_unreadable_forgotten_list_is_said(self):
        state = _make_state_with_facts([_fact("1")])
        state.get_client().forget_ledger.unreadable = True
        result = json.loads(await tools.export_all({}, state))
        assert "forgotten" in result["forgotten_check"]
        assert "forgotten_check" in json.loads(Path(result["export_path"]).read_text())

    def test_the_tool_is_for_a_clear_request(self):
        from totalreclaw.hermes import schemas

        text = schemas.EXPORT["description"]
        assert "ONLY when the user asks" in text and "is recall, not export" in text


class TestExportAuditRealClient:
    """The auditor's cases, with the real client."""

    @pytest.fixture(autouse=True)
    def _state_dir(self, tmp_path, monkeypatch):
        monkeypatch.setenv("TOTALRECLAW_STATE_DIR", str(tmp_path))

    @staticmethod
    async def _run(listed: list):
        from totalreclaw.client import TotalReclaw
        from totalreclaw.write_gate import ledger_for

        client = TotalReclaw.__new__(TotalReclaw)
        client.export_all = AsyncMock(return_value=[_fact(i) for i in listed])
        state = MagicMock()
        state.get_client.return_value = client
        return ledger_for(client), state

    @pytest.mark.asyncio
    async def test_an_import_or_a_pin_that_is_not_listed_is_said(self):
        ledger, state = await self._run(["kept"])
        ledger.record_blob("imported", "{}", pending=True)
        ledger.record_blob("imported", "{}")  # confirmed; no record_write
        ledger.record_blob("pinned-copy", "{}")
        ledger.rename("old", "pinned-copy", pinned=True)
        result = json.loads(await tools.export_all({}, state))
        assert result["unconfirmed"] == 2 and result["incomplete"] is True

    @pytest.mark.asyncio
    async def test_removed_copies_are_left_out_while_the_index_is_behind(self):
        from totalreclaw.client import TotalReclaw
        from totalreclaw.write_gate import ledger_for

        client = TotalReclaw.__new__(TotalReclaw)
        client._ensure_address = AsyncMock()
        client._ensure_registered = AsyncMock()
        client._keys = MagicMock()
        client._wallet_address = "0x" + "ab" * 20
        client._eoa_address = "0x" + "cd" * 20
        client._relay = MagicMock()
        ledger_for(client).forget("exact-copy")
        forgotten = MagicMock(entries=lambda: [{"id": "forgotten"}])
        with patch("totalreclaw.client.export_facts", new=AsyncMock(return_value=[])) as read, \
                patch.object(TotalReclaw, "forget_ledger", forgotten):
            await client.export_all()
        assert {"forgotten", "exact-copy"} <= set(read.call_args.kwargs["skip_ids"])
