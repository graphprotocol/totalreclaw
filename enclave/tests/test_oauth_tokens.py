from __future__ import annotations

import asyncio
import sqlite3

import pytest

from tests.oauth_support import (
    DEV_RESOURCE,
    GROK_CB,
    GROK_EXCHANGE,
    SEALER,
    events,
    issue_code,
    signed_rows,
    token_resolver,
    token_service,
)
from tests.support import VAULT_A, VAULT_B
from totalreclaw_enclave.audit import AuditLogger
from totalreclaw_enclave.clock import FixedClock
from totalreclaw_enclave.db import Database
from totalreclaw_enclave.oauth.credentials import (
    ACCESS_TOKEN_RE,
    REFRESH_TOKEN_RE,
    new_access_token,
    new_grant_id,
    new_refresh_token,
    next_tokens,
    refresh_grant_id,
    sha256_hex,
)
from totalreclaw_enclave.oauth.policy import (
    ACCESS_TOKEN_TTL_S,
    AUTH_CODE_TTL_S,
    MAX_CONNECTIONS_PER_VAULT,
    MAX_REFRESHES_PER_HOUR,
    MAX_REPEATS,
    REFRESH_REPEAT_S,
    REFRESH_TOKEN_IDLE_TTL_S,
    REPEATED_OFTEN,
)
from totalreclaw_enclave.oauth.tokens import (
    GRANT_ROW_RETENTION_S,
    IssuedTokens,
    TokenGrantError,
    TokenService,
)
from totalreclaw_enclave.rows import SignedRows
from totalreclaw_enclave.sealing import EnclaveSealer


async def exchange(service: TokenService, code: str, verifier: str, **overrides: object) -> IssuedTokens:
    args: dict[str, object] = {
        "code": code,
        "client_id": "grok",
        "redirect_uri": GROK_CB,
        "code_verifier": verifier,
        "resource": None,
    }
    args.update(overrides)
    return await service.exchange_code(**args)  # type: ignore[arg-type]


async def token_row(db: Database, token: str):
    return await db.fetchone("SELECT * FROM tokens WHERE token_hash = ?", (sha256_hex(token),))


async def grant_row(db: Database, refresh_token: str):
    return await db.fetchone("SELECT * FROM grants WHERE grant_id = ?", (refresh_grant_id(refresh_token),))


# --- authorization_code ------------------------------------------------------------------


async def test_code_exchange_issues_a_hashed_token_pair(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    code, verifier = await issue_code(db, clock)
    issued = await exchange(service, code, verifier, resource=DEV_RESOURCE)
    assert ACCESS_TOKEN_RE.fullmatch(issued.access_token)
    assert REFRESH_TOKEN_RE.fullmatch(issued.refresh_token)
    assert issued.response_body() == {
        "access_token": issued.access_token,
        "token_type": "Bearer",
        "expires_in": 3600,
        "refresh_token": issued.refresh_token,
        "scope": "account.read memory.read memory.write",
    }
    assert issued.access_token not in repr(issued) and issued.refresh_token not in repr(issued)
    access = await token_row(db, issued.access_token)
    grant = await grant_row(db, issued.refresh_token)
    assert (grant["vault_id"], grant["client_id"], grant["resource"]) == (VAULT_A, "grok", DEV_RESOURCE)
    assert access["expires_at"] == clock.now() + ACCESS_TOKEN_TTL_S
    assert grant["expires_at"] == clock.now() + REFRESH_TOKEN_IDLE_TTL_S
    assert access["grant_id"] == grant["grant_id"] and grant["ended_at"] is None
    assert grant["refresh_hash"] == sha256_hex(issued.refresh_token)


async def test_code_is_single_use_and_a_replay_revokes_what_it_issued(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    code, verifier = await issue_code(db, clock)
    issued = await exchange(service, code, verifier)
    with pytest.raises(TokenGrantError) as info:
        await exchange(service, code, verifier)
    assert (info.value.error, info.value.reason, info.value.grant_ended) == (
        "invalid_grant",
        "code_replay",
        True,
    )
    assert await grant_row(db, issued.refresh_token) is None  # the last connection: all of the vault is gone
    assert await token_resolver(db, clock).resolve(issued.access_token) is None


@pytest.mark.parametrize(
    "overrides, error, reason",
    [
        ({"client_id": "dcr_other"}, "invalid_grant", "client_mismatch"),
        ({"redirect_uri": GROK_EXCHANGE}, "invalid_grant", "redirect_mismatch"),
        ({"redirect_uri": GROK_CB + "/"}, "invalid_grant", "redirect_mismatch"),
        ({"resource": DEV_RESOURCE + "/"}, "invalid_target", "resource_mismatch"),
        ({"code_verifier": "x" * 43}, "invalid_grant", "pkce_mismatch"),
        ({"code_verifier": "short"}, "invalid_grant", "pkce_mismatch"),
    ],
)
async def test_a_wrong_exchange_fails_and_still_consumes_the_code(
    db: Database, clock: FixedClock, overrides: dict[str, object], error: str, reason: str
) -> None:
    service = token_service(db, clock)
    code, verifier = await issue_code(db, clock)
    with pytest.raises(TokenGrantError) as info:
        await exchange(service, code, verifier, **overrides)
    assert (info.value.error, info.value.reason) == (error, reason)
    with pytest.raises(TokenGrantError) as again:
        await exchange(service, code, verifier)  # now correct, but the code is spent
    assert again.value.reason == "code_replay" and again.value.grant_ended is False
    assert (await db.fetchone("SELECT count(*) FROM tokens"))[0] == 0


async def test_expired_unknown_and_malformed_codes(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    code, verifier = await issue_code(db, clock)
    clock.advance(AUTH_CODE_TTL_S)
    with pytest.raises(TokenGrantError) as expired:
        await exchange(service, code, verifier)
    assert expired.value.reason == "code_expired"
    for bogus in ("trac_" + "A" * 43, "not-a-code", ""):
        with pytest.raises(TokenGrantError) as unknown:
            await exchange(service, bogus, verifier)
        assert unknown.value.reason == "unknown_code"


# --- refresh_token -------------------------------------------------------------------------


async def issued_pair(db: Database, clock: FixedClock, service: TokenService, **kw: object) -> IssuedTokens:
    code, verifier = await issue_code(db, clock, **kw)  # type: ignore[arg-type]
    return await exchange(service, code, verifier)


async def test_refresh_rotates_and_restarts_the_idle_clock(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    clock.advance(REFRESH_TOKEN_IDLE_TTL_S - 1)
    second = await service.refresh(
        refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=None
    )
    assert second.refresh_token != first.refresh_token
    assert refresh_grant_id(second.refresh_token) == refresh_grant_id(first.refresh_token)
    grant = await grant_row(db, first.refresh_token)
    assert grant["previous_hash"] == sha256_hex(first.refresh_token)
    assert grant["refresh_hash"] == sha256_hex(second.refresh_token)
    assert grant["expires_at"] == clock.now() + REFRESH_TOKEN_IDLE_TTL_S
    assert second.scope == first.scope
    clock.advance(REFRESH_TOKEN_IDLE_TTL_S - 1)
    third = await service.refresh(
        refresh_token=second.refresh_token, client_id="grok", scopes=None, resource=None
    )
    assert ACCESS_TOKEN_RE.fullmatch(third.access_token)


async def test_reusing_a_rotated_refresh_token_ends_the_connection(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    second = await service.refresh(
        refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=None
    )
    clock.advance(REFRESH_REPEAT_S + 1)
    with pytest.raises(TokenGrantError) as info:
        await service.refresh(refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=None)
    assert (info.value.reason, info.value.grant_ended) == ("refresh_reuse", True)
    assert await grant_row(db, first.refresh_token) is None
    with pytest.raises(TokenGrantError):
        await service.refresh(
            refresh_token=second.refresh_token, client_id="grok", scopes=None, resource=None
        )


async def test_the_sweep_keeps_a_live_connection_and_its_memory_of_reuse(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    await issued_pair(db, clock, service)  # another connection, so that the vault stays
    first = await issued_pair(db, clock, service)
    second = await refresh(service, first.refresh_token)
    clock.advance(ACCESS_TOKEN_TTL_S)
    assert await service.sweep() == 3  # the access tokens
    third = await refresh(service, second.refresh_token)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, first.refresh_token)
    assert info.value.reason == "refresh_reuse" and info.value.grant_ended
    assert await token_resolver(db, clock).resolve(third.access_token) is None
    assert await service.sweep() == 0
    clock.advance(GRANT_ROW_RETENTION_S)
    assert await service.sweep() == 2  # the connection and its last access token
    assert await grant_row(db, first.refresh_token) is None


async def test_a_refresh_token_from_another_client_ends_the_connection(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    with pytest.raises(TokenGrantError) as info:
        await service.refresh(
            refresh_token=first.refresh_token, client_id="dcr_thief", scopes=None, resource=None
        )
    assert (info.value.reason, info.value.grant_ended) == ("client_mismatch", True)
    assert await grant_row(db, first.refresh_token) is None


async def test_refresh_may_narrow_but_never_widen_scopes(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service, scopes=frozenset({"memory.read", "account.read"}))
    narrowed = await service.refresh(
        refresh_token=first.refresh_token, client_id="grok", scopes=frozenset({"memory.read"}), resource=None
    )
    assert narrowed.scope == "memory.read"
    with pytest.raises(TokenGrantError) as info:
        await service.refresh(
            refresh_token=narrowed.refresh_token,
            client_id="grok",
            scopes=frozenset({"memory.read", "memory.write"}),
            resource=None,
        )
    assert (info.value.error, info.value.reason) == ("invalid_scope", "scope_widening")


async def test_refresh_resource_binding_and_expiry(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    with pytest.raises(TokenGrantError) as target:
        await service.refresh(
            refresh_token=first.refresh_token,
            client_id="grok",
            scopes=None,
            resource="https://other.example/mcp",
        )
    assert target.value.error == "invalid_target"
    ok = await service.refresh(
        refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=DEV_RESOURCE
    )
    clock.advance(REFRESH_TOKEN_IDLE_TTL_S)
    with pytest.raises(TokenGrantError) as expired:
        await service.refresh(refresh_token=ok.refresh_token, client_id="grok", scopes=None, resource=None)
    assert expired.value.reason == "refresh_expired"


async def test_unknown_refresh_tokens_touch_nothing(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    for bogus in (new_refresh_token(new_grant_id()), "trrt_short", new_access_token()):
        with pytest.raises(TokenGrantError) as info:
            await service.refresh(refresh_token=bogus, client_id="grok", scopes=None, resource=None)
        assert info.value.reason == "unknown_refresh" and info.value.grant_ended is False
    assert (await grant_row(db, first.refresh_token))["ended_at"] is None


# --- revocation (RFC 7009) ---------------------------------------------------------------------


async def test_revoking_a_refresh_token_ends_its_connection(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    revoked = await service.revoke(token=first.refresh_token, client_id="grok")
    assert revoked is not None and revoked.kind == "refresh"
    assert await token_resolver(db, clock).resolve(first.access_token) is None


async def test_revoking_an_access_token_revokes_only_it(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    revoked = await service.revoke(token=first.access_token, client_id="grok")
    assert revoked is not None and revoked.kind == "access"
    assert (await grant_row(db, first.refresh_token))["ended_at"] is None
    await service.refresh(refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=None)


async def test_revocation_by_another_client_or_of_unknown_tokens_changes_nothing(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    assert await service.revoke(token=first.refresh_token, client_id="dcr_other") is None
    assert await service.revoke(token=new_access_token(), client_id="grok") is None
    assert await service.revoke(token="garbage", client_id="grok") is None
    assert (await grant_row(db, first.refresh_token))["ended_at"] is None


async def test_unpairing_the_vault_deletes_its_tokens(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    await db.execute("DELETE FROM vaults WHERE vault_id = ?", (VAULT_A,))
    assert await token_row(db, first.access_token) is None
    with pytest.raises(TokenGrantError) as info:
        await service.refresh(refresh_token=first.refresh_token, client_id="grok", scopes=None, resource=None)
    assert info.value.reason == "unknown_refresh"


# --- repeating a refresh ---------------------------------------------------------------------------


async def refresh(service: TokenService, token: str, **overrides: object) -> IssuedTokens:
    args: dict[str, object] = {"client_id": "grok", "scopes": None, "resource": None, **overrides}
    return await service.refresh(refresh_token=token, **args)  # type: ignore[arg-type]


async def test_a_repeat_within_a_minute_gets_the_same_tokens_up_to_ten_times(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    second = await refresh(service, first.refresh_token)
    clock.advance(REFRESH_REPEAT_S - 1)
    again = await refresh(service, first.refresh_token)
    assert (again.access_token, again.refresh_token) == (second.access_token, second.refresh_token)
    assert again.expires_in == second.expires_in - (REFRESH_REPEAT_S - 1)
    for _ in range(MAX_REPEATS - 1):
        assert (await refresh(service, first.refresh_token)).refresh_token == second.refresh_token
    assert (await events(db)).count("oauth.refresh.repeated") == 1
    for _ in range(2):
        with pytest.raises(TokenGrantError) as more:
            await refresh(service, first.refresh_token)
        assert more.value.error == "temporarily_unavailable" and not more.value.grant_ended
        assert more.value.retry_after == 1
    assert await token_resolver(db, clock).resolve(second.access_token) is not None
    assert ACCESS_TOKEN_RE.fullmatch((await refresh(service, second.refresh_token)).access_token)
    with pytest.raises(TokenGrantError) as old:
        await refresh(service, first.refresh_token)
    assert old.value.grant_ended


async def test_after_ten_repeats_and_the_minute_the_old_token_ends_the_connection(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    for _ in range(MAX_REPEATS + 1):
        second = await refresh(service, first.refresh_token)
    clock.advance(REFRESH_REPEAT_S + 1)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, first.refresh_token)
    assert info.value.error == "invalid_grant" and info.value.grant_ended
    with pytest.raises(TokenGrantError):
        await refresh(service, second.refresh_token)


async def test_the_minute_counts_from_the_first_refresh(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    await refresh(service, first.refresh_token)
    for _ in range(3):
        clock.advance(20)
        await refresh(service, first.refresh_token)
    clock.advance(1)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, first.refresh_token)
    assert info.value.grant_ended


async def test_repeats_in_many_refreshes_in_a_row_are_recorded_once(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    tokens = await issued_pair(db, clock, service)

    async def rounds(count: int, *, repeat: bool) -> None:
        nonlocal tokens
        for _ in range(count):
            following = await refresh(service, tokens.refresh_token)
            if repeat:
                await refresh(service, tokens.refresh_token)
                await refresh(service, tokens.refresh_token)
            tokens = following

    async def recorded() -> int:
        return (await events(db)).count("oauth.refresh.repeated_often")

    await rounds(REPEATED_OFTEN - 1, repeat=True)
    await rounds(1, repeat=False)  # the row is broken
    await rounds(REPEATED_OFTEN - 1, repeat=True)
    assert await recorded() == 0
    await rounds(4, repeat=True)
    assert await recorded() == 1
    rows = await db.fetchall("SELECT details FROM audit_log WHERE event = 'oauth.refresh.repeated_often'")
    assert [row["details"] for row in rows] == ["{}"]


async def test_an_old_row_put_back_counts_as_reuse(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    old = await grant_row(db, first.refresh_token)
    await refresh(service, first.refresh_token)

    def put_back(conn: sqlite3.Connection) -> None:
        names = [name for name in old.keys() if name != "grant_id"]
        sets = ", ".join(f"{name} = ?" for name in names)
        conn.execute(
            f"UPDATE grants SET {sets} WHERE grant_id = ?", (*(old[n] for n in names), old["grant_id"])
        )

    await db.run(put_back)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, first.refresh_token)
    assert info.value.reason == "refresh_reuse" and info.value.grant_ended


async def test_two_refreshes_at_the_same_moment_get_the_same_tokens(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    one, two = await asyncio.gather(
        refresh(service, first.refresh_token), refresh(service, first.refresh_token)
    )
    assert one == two
    assert ACCESS_TOKEN_RE.fullmatch((await refresh(service, one.refresh_token)).access_token)


@pytest.mark.parametrize("how", ["late", "other_client", "after_the_next_refresh", "other_scope"])
async def test_every_other_reuse_ends_the_connection(db: Database, clock: FixedClock, how: str) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    latest = await refresh(service, first.refresh_token)
    overrides: dict[str, object] = {}
    if how == "late":
        clock.advance(REFRESH_REPEAT_S + 1)
    elif how == "other_client":
        overrides["client_id"] = "dcr_thief"
    elif how == "other_scope":
        overrides["scopes"] = frozenset({"memory.read"})
    else:
        latest = await refresh(service, latest.refresh_token)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, first.refresh_token, **overrides)
    assert info.value.error == "invalid_grant" and info.value.grant_ended
    with pytest.raises(TokenGrantError):
        await refresh(service, latest.refresh_token)


async def test_keys_that_cannot_be_deleted_now_change_no_answer(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    gone: list[str] = []
    service = token_service(db, clock, vault_removed=gone.append)
    first = await issued_pair(db, clock, service)
    with monkeypatch.context() as patch:
        patch.setattr("totalreclaw_enclave.oauth.tokens.remove_vault", _disk_full)
        assert await service.revoke(token=first.refresh_token, client_id="grok") is not None
    assert (await grant_row(db, first.refresh_token))["ended_at"] == clock.now() and gone == []
    assert await service.sweep_vaults() == 1 and gone == [VAULT_A]


async def test_the_next_tokens_need_the_root(db: Database, clock: FixedClock) -> None:
    grant = new_grant_id()
    token = new_refresh_token(grant)
    access, following = next_tokens(SEALER, token, grant)
    assert ACCESS_TOKEN_RE.fullmatch(access) and refresh_grant_id(following) == grant
    assert next_tokens(SEALER, token, grant) == (access, following)
    other = EnclaveSealer(OtherRoot())
    await other.load()
    assert access != next_tokens(other, token, grant)[0]


# --- the connection as a whole ------------------------------------------------------------------------


async def test_a_connection_ends_at_its_maximum_age_although_it_is_refreshed(
    db: Database, clock: FixedClock
) -> None:
    day = 86400
    service = token_service(db, clock, grant_max_age_s=100 * day)
    tokens = await issued_pair(db, clock, service)
    for _ in range(2):
        clock.advance(49 * day)
        tokens = await refresh(service, tokens.refresh_token)
    clock.advance(2 * day - 60)
    tokens = await refresh(service, tokens.refresh_token)
    assert tokens.expires_in == 60
    clock.advance(60)
    with pytest.raises(TokenGrantError) as info:
        await refresh(service, tokens.refresh_token)
    assert info.value.reason == "refresh_expired"


async def test_a_failed_audit_write_leaves_the_old_token_usable(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = token_service(db, clock)
    first = await issued_pair(db, clock, service)
    with monkeypatch.context() as patch:
        patch.setattr(AuditLogger, "write", _disk_full)
        with pytest.raises(sqlite3.OperationalError):
            await refresh(service, first.refresh_token)
    assert ACCESS_TOKEN_RE.fullmatch((await refresh(service, first.refresh_token)).access_token)


def _disk_full(*_args: object, **_kwargs: object) -> None:
    raise sqlite3.OperationalError("database or disk is full")


class OtherRoot:
    kind = "ckd"

    async def get_root(self) -> bytearray:
        return bytearray(range(1, 33))


async def test_a_lowered_maximum_age_ends_older_connections(db: Database, clock: FixedClock) -> None:
    tokens = await issued_pair(db, clock, token_service(db, clock))
    clock.advance(2 * 86400)
    with pytest.raises(TokenGrantError) as info:
        await refresh(token_service(db, clock, grant_max_age_s=86400), tokens.refresh_token)
    assert info.value.reason == "refresh_expired"


async def test_an_ended_connection_is_audited_once(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    tokens = await issued_pair(db, clock, service)
    await service.revoke(token=tokens.refresh_token, client_id="grok")
    for _ in range(3):
        with pytest.raises(TokenGrantError):
            await refresh(service, tokens.refresh_token)
    assert (await events(db)).count("oauth.grant.ended") == 1


async def test_a_lowered_maximum_age_also_ends_an_access_token(db: Database, clock: FixedClock) -> None:
    tokens = await issued_pair(db, clock, token_service(db, clock))
    clock.advance(ACCESS_TOKEN_TTL_S - 1)
    assert await token_resolver(db, clock).resolve(tokens.access_token) is not None
    assert await token_resolver(db, clock, grant_max_age_s=60).resolve(tokens.access_token) is None


async def test_too_many_refreshes_in_an_hour_wait_and_keep_the_connection(
    db: Database, clock: FixedClock
) -> None:
    service = token_service(db, clock)
    tokens = await issued_pair(db, clock, service)
    for _ in range(MAX_REFRESHES_PER_HOUR):
        clock.advance(1)
        tokens = await refresh(service, tokens.refresh_token)
    for _ in range(2):
        with pytest.raises(TokenGrantError) as info:
            await refresh(service, tokens.refresh_token)
        assert info.value.error == "temporarily_unavailable" and not info.value.grant_ended
        assert info.value.retry_after == 3600 - MAX_REFRESHES_PER_HOUR
    assert await token_resolver(db, clock).resolve(tokens.access_token) is not None
    clock.advance(info.value.retry_after)
    assert ACCESS_TOKEN_RE.fullmatch((await refresh(service, tokens.refresh_token)).access_token)


async def test_the_end_of_a_connection_is_one_write(
    db: Database, clock: FixedClock, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = token_service(db, clock)
    tokens = await issued_pair(db, clock, service)
    for _ in range(5):
        tokens = await refresh(service, tokens.refresh_token)
    written: list[str] = []
    update = SignedRows.update
    monkeypatch.setattr(SignedRows, "update", lambda *a, **kw: written.append(a[2]) or update(*a, **kw))
    await service.revoke(token=tokens.refresh_token, client_id="grok")
    assert written == ["grants"]


async def test_a_new_connection_above_the_limit_ends_the_one_unused_longest(
    db: Database, clock: FixedClock
) -> None:
    service, resolver = token_service(db, clock), token_resolver(db, clock)
    other_vault = await issued_pair(db, clock, service, vault_id=VAULT_B)
    oldest = await issued_pair(db, clock, service)
    clock.advance(1)
    unused = await issued_pair(db, clock, service)
    clock.advance(1)
    oldest = await refresh(service, oldest.refresh_token)  # used: no longer the first to go
    for _ in range(MAX_CONNECTIONS_PER_VAULT - 1):
        clock.advance(1)
        newest = await issued_pair(db, clock, service)
    assert await resolver.resolve(unused.access_token) is None
    for kept in (other_vault, oldest, newest):
        assert await resolver.resolve(kept.access_token) is not None
    assert (await events(db)).count("oauth.grant.ended") == 1


async def test_a_stopped_vault_has_no_connection(db: Database, clock: FixedClock) -> None:
    service = token_service(db, clock)
    tokens = await issued_pair(db, clock, service)
    code, verifier = await issue_code(db, clock)
    rows = signed_rows(db, clock)

    def stop(conn: sqlite3.Connection) -> None:
        row = rows.read_one(conn, "vaults", VAULT_A)
        assert row is not None
        rows.update(conn, "vaults", row, stopped_at=clock.now())

    await db.run(stop)
    assert await token_resolver(db, clock).resolve(tokens.access_token) is None
    with pytest.raises(TokenGrantError) as refreshed:
        await refresh(service, tokens.refresh_token)
    with pytest.raises(TokenGrantError) as exchanged:
        await exchange(service, code, verifier)
    assert refreshed.value.reason == exchanged.value.reason == "vault_stopped"
