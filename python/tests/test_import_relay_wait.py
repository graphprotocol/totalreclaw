"""An import and a relay that answers 429 on ``/v1/bundler``."""
from __future__ import annotations

import asyncio

import httpx
import pytest

from totalreclaw.imports import relay_wait
from totalreclaw.userop import NothingSentError, UserOpAmbiguousError


def _refusal(status=429, headers=None, body=None, *, sent=False) -> Exception:
    """The error of a write, chained as the write path chains it."""
    request = httpx.Request("POST", "https://relay.invalid/v1/bundler")
    resp = httpx.Response(status, headers=headers, json=body, request=request)
    cause = httpx.HTTPStatusError("refused", request=request, response=resp)
    err = RuntimeError(f"UserOp submission failed: HTTP {status}")
    err.__cause__ = cause
    if not sent:
        err.nothing_sent = True
    return err


def _run(errors, *, wait=True, stopped=lambda: False):
    calls, pauses, busy = [], [], []

    async def send():
        calls.append(1)
        if errors:
            raise errors.pop(0)
        return "stored"

    async def go():
        return await relay_wait.send_when_free(
            send, wait=wait, stopped=stopped, on_pause=pauses.append, on_busy=busy.append,
        )

    try:
        result = asyncio.run(go())
    except Exception as e:  # noqa: BLE001
        result = e
    return result, len(calls), pauses, busy


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    """Pauses take no time: the clock moves with each sleep."""
    now = [0.0]

    async def sleep(seconds):
        now[0] += seconds

    monkeypatch.setattr(relay_wait.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(relay_wait.asyncio, "sleep", sleep)
    monkeypatch.setattr(relay_wait.random, "uniform", lambda a, b: 0.0)


@pytest.mark.parametrize("error, seconds", [
    (_refusal(headers={"retry-after": "120"}), 120),
    (_refusal(body={"retry_after": 2220}), 2220),
    (_refusal(), relay_wait.FIRST_WAIT_S),
])
def test_waits_for_the_named_time_and_sends_again(error, seconds):
    result, calls, pauses, busy = _run([error])
    assert (result, calls, pauses, busy) == ("stored", 2, [seconds, None], [])


def test_pauses_grow_without_a_named_time():
    result, _, pauses, _ = _run([_refusal(), _refusal(), _refusal()])
    assert result == "stored"
    assert [p for p in pauses if p] == [15.0, 30.0, 60.0]


def test_a_tool_call_does_not_wait():
    error = _refusal(headers={"retry-after": "120"})
    result, calls, pauses, busy = _run([error], wait=False)
    assert (result, calls, pauses, busy) == (error, 1, [], [120.0])


def test_stops_at_the_limit():
    errors = [_refusal(body={"retry_after": 2000}) for _ in range(5)]
    result, calls, _, busy = _run(errors)
    assert isinstance(result, RuntimeError) and calls == 2 and busy == [2000.0]


def test_a_stop_ends_the_pause():
    result, calls, pauses, _ = _run([_refusal(body={"retry_after": 600})], stopped=lambda: True)
    assert isinstance(result, RuntimeError) and calls == 1 and pauses == [600.0]


@pytest.mark.parametrize("error", [
    _refusal(403),
    _refusal(sent=True),
    UserOpAmbiguousError("may be stored", fact_ids=[], hashes=[], nonce=0, sent_block=0),
    NothingSentError("another account is busy"),
])
def test_nothing_else_is_sent_again(error):
    result, calls, pauses, busy = _run([error])
    assert (result, calls, pauses, busy) == (error, 1, [], [])


def test_the_background_import_shows_the_pause_and_stops_on_a_busy_relay(tmp_path, monkeypatch):
    from datetime import datetime, timezone
    from unittest.mock import AsyncMock, MagicMock

    import totalreclaw.import_state as import_state
    from totalreclaw.hermes import import_tools
    from totalreclaw.imports.adapters.types import BatchImportResult

    monkeypatch.setattr(import_state, "IMPORT_STATE_DIR", tmp_path)
    dispatch = MagicMock()
    dispatch._persist_import_memory = AsyncMock()
    monkeypatch.setattr(import_tools, "_dispatch_module", lambda: dispatch)
    now = datetime.now(timezone.utc)
    import_state.write_import_state(import_state.ImportState(
        import_id="busy-1", source="chatgpt", status="running",
        started_at=now.isoformat(), last_updated=now.isoformat(),
    ))
    seen: list = []
    engine = MagicMock()

    async def process_batch(**kwargs):
        assert engine.wait_for_relay is True
        engine.on_relay_pause(120)
        seen.append(import_state.read_import_state("busy-1").errors)
        engine.on_relay_pause(None)
        seen.append(import_state.read_import_state("busy-1").errors)
        return BatchImportResult(
            relay_busy=True, chunks_open=2, remaining_chunks=3, success=False, batch_offset=0,
            batch_size=5, chunks_processed=5, total_chunks=10, facts_extracted=0,
            facts_stored=0, is_complete=False,
        )

    engine.process_batch = AsyncMock(side_effect=process_batch)
    asyncio.run(import_tools._run_import_batches(
        MagicMock(), engine, "chatgpt", "/x.json", None, "busy-1", 10, 2, 5, now,
    ))

    assert "goes on by itself at about" in seen[0][0] and seen[1] == []
    final = import_state.read_import_state("busy-1")
    assert (final.status, final.chunks_open, engine.process_batch.await_count) == ("failed", 5, 1)
    assert engine.wait_for_relay is False and engine.on_relay_pause is None


@pytest.mark.parametrize("named", ["inf", "1e12"])
def test_a_very_large_named_time_still_stops(named):
    result, calls, _, busy = _run([_refusal(headers={"retry-after": named})])
    assert calls == 1 and busy == [relay_wait.NAMED_CAP_S]
    assert relay_wait.clock_in(busy[0]).endswith("UTC") and "-" in relay_wait.clock_in(busy[0])


def test_the_pause_grows_when_the_relay_names_zero():
    _, _, pauses, _ = _run([_refusal(headers={"retry-after": "0"}) for _ in range(4)])
    assert [p for p in pauses if p] == [1.0, 15.0, 30.0, 60.0]


def test_another_account_paired_during_the_pause_stops_the_import(tmp_path, monkeypatch):
    from datetime import datetime, timezone
    from unittest.mock import AsyncMock, MagicMock

    import totalreclaw.import_state as import_state
    from totalreclaw.hermes import import_tools
    from totalreclaw.imports.adapters.types import BatchImportResult

    monkeypatch.setattr(import_state, "IMPORT_STATE_DIR", tmp_path)
    dispatch = MagicMock()
    dispatch._persist_import_memory = AsyncMock()
    monkeypatch.setattr(import_tools, "_dispatch_module", lambda: dispatch)
    now = datetime.now(timezone.utc)
    import_state.write_import_state(import_state.ImportState(
        import_id="swap-1", source="chatgpt", status="running",
        started_at=now.isoformat(), last_updated=now.isoformat(),
    ))
    old, new = MagicMock(eoa_address="0xaaa"), MagicMock(eoa_address="0xbbb")
    state = MagicMock()
    state.get_client.return_value = old
    engine = MagicMock(_client=old)
    writes: list = []

    async def process_batch(**kwargs):
        async def send():
            writes.append(state.get_client().eoa_address)
            raise _refusal(body={"retry_after": 600})

        def pause(seconds):
            state.get_client.return_value = new  # paired during the pause

        with pytest.raises(RuntimeError):
            await relay_wait.send_when_free(
                send, wait=True, stopped=engine.should_stop, on_pause=pause, on_busy=pause,
            )
        return BatchImportResult(
            success=False, batch_offset=0, batch_size=5, chunks_processed=5, total_chunks=10,
            facts_extracted=0, facts_stored=0, is_complete=False, remaining_chunks=5,
        )

    engine.process_batch = AsyncMock(side_effect=process_batch)
    asyncio.run(import_tools._run_import_batches(
        state, engine, "chatgpt", "/x.json", None, "swap-1", 10, 2, 5, now,
    ))

    final = import_state.read_import_state("swap-1")
    assert final.status == "failed" and "Another account" in final.errors[0]
    assert len(writes) == 1 and engine.process_batch.await_count == 1


@pytest.mark.parametrize("stage", ["gas price", "send"])
def test_a_refusal_from_userop_is_waited_on(monkeypatch, stage):
    """The real write path, a relay that answers 429 once: the error it raises is
    one the import waits on, and the second try writes once."""
    from totalreclaw import userop

    from .fakes.fake_erc4337 import SENDER_DEFAULT, HttpFault, VirtualClock, World

    world = World()
    VirtualClock(monkeypatch, world)
    account = world.acct(SENDER_DEFAULT)
    account.code_history.append((0, True))
    if stage == "send":
        world.send_faults.append("http429")
    else:
        real, refused = world.relay_rpc, []

        def relay_rpc(method, params):
            if method == "pimlico_getUserOperationGasPrice" and not refused:
                refused.append(1)
                raise HttpFault(429)
            return real(method, params)

        world.relay_rpc = relay_rpc
    seen = []

    async def send():
        try:
            return await userop.build_and_send_userop_batch(
                sender=SENDER_DEFAULT, eoa_address="0x" + "22" * 20, eoa_private_key=bytes([7]) * 32,
                protobuf_payloads=[b"one", b"two"], fact_ids=["one", "two"],
                relay_url="http://relay.test", auth_key_hex="ab" * 32,
                wallet_address=SENDER_DEFAULT, chain_id=100)
        except Exception as e:
            seen.append(relay_wait.refused_wait(e)[0])
            raise

    async def run():
        await relay_wait.send_when_free(
            send, wait=True, stopped=lambda: False, on_pause=lambda s: None, on_busy=lambda s: None)

    asyncio.run(run())
    world.advance(60)
    assert seen == [True]
    assert world.op_count_executed(SENDER_DEFAULT) == 1
