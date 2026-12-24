"""
TotalReclaw Client -- High-level API.

Usage:
    from totalreclaw import TotalReclaw

    client = TotalReclaw(recovery_phrase="abandon abandon ...")
    await client.remember("Pedro prefers dark mode")
    results = await client.recall("What does Pedro prefer?")
    await client.forget(results[0].id)
    facts = await client.export_all()
    status = await client.status()
    await client.close()

Legacy parameter names (mnemonic, relay_url) are still accepted for
backwards compatibility but are deprecated.
"""
from __future__ import annotations
import asyncio
import logging
import os
import re
import time
from typing import TYPE_CHECKING, Any, Callable, Optional

import httpx as _httpx

from . import fact_ids as _fact_ids
from .bundle import DerivedBundle
from .crypto import (
    derive_keys_from_mnemonic,
    derive_lsh_seed,
    compute_auth_key_hash,
    decrypt,
    DerivedKeys,
)
from .lsh import LSHHasher
from .phrase_account import account_from_phrase, phrase_problem
from .relay import (
    RelayClient,
    BillingStatus,
    RelayReadBlocked,
    RelayWriteQuotaExceeded,
    _default_relay_url,
    _client_header_value,
)
from .reranker import RerankerResult
from .forget_guard import ForgetLedger
from .tuning_loop import remove_decision_rows
from .local_files import LocalVault
from .operations import (
    ForgetResult,
    WalletContext,
    store_fact,
    store_fact_batch,
    search_facts,
    forget_fact,
    fetch_fact_plaintext,
    export_facts,
    pin_fact,
    unpin_fact,
    get_fact_pin_status,
    get_fact_source,
    get_fact_state,
    fact_removed,
    find_existing_content_fps,
    fetch_recent_facts as _fetch_recent_facts,
    # internal#448 — byte-capped batching + halve-on-simfail hoisted into the
    # shared write path so EVERY remember_batch caller inherits it.
    group_and_store_adaptive,
    MAX_BATCH_BYTES,
    MAX_BATCH_GROUP_COUNT,
)
from .retype_setscope import execute_retype, execute_set_scope
from .forget_op import forget_memory
from .write_gate import ledger_for, register_writes, store_unblocked, update_view, view_cache_for
from .userop import DATA_EDGE_ADDRESS as _PROD_DATA_EDGE_ADDRESS_DEFAULT
from .userop import (
    _is_shutdown_error,
    NothingSentError,
    UserOpAmbiguousError,
    UserOpDroppedError,
    UserOpRevertedError,
    DataEdgeOverrideInUse,
    register_data_edge_refresher,
    resolve_op_fate,
    settle_pending_writes,
)

if TYPE_CHECKING:
    from .agent.pending_store import PendingStoreQueue

logger = logging.getLogger(__name__)

# Smart Account address derivation constants
# These match the CREATE2 deterministic address generation used by
# SimpleSmartAccount in the permissionless library
SIMPLE_ACCOUNT_FACTORY = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985"
ENTRYPOINT_V07 = "0x0000000071727De22E5E9d8BAf0edAc6f37da032"

# Default chain IDs for the two supported tiers.
#
# Free tier -> Base Sepolia (testnet, Pimlico sponsors gas).
# Pro tier  -> Gnosis mainnet (permanent on-chain storage).
#
# The user-facing ``TOTALRECLAW_CHAIN_ID`` override was removed in the v1
# env cleanup; chain selection is now derived from billing tier. See
# :func:`TotalReclaw.resolve_chain_id` and the MCP equivalent at
# ``mcp/src/index.ts`` line ~346 for the cross-implementation contract.
DEFAULT_CHAIN_ID_FREE: int = 84532
DEFAULT_CHAIN_ID_PRO: int = 100
CHAIN_ID_AUTODETECT_TIMEOUT_SECONDS: float = 5.0


def _chain_id_from_billing(payload: object) -> int:
    """Resolve the target chain id from a ``/v1/billing/status`` payload.

    Precedence (root fix #364 / totalreclaw-relay#21):

    1. **Authoritative ``chain_id`` field** — consumed verbatim when the relay
       emits a positive integer. The relay sources it from its own
       ``getChainConfigForTier(tier)``, so after the ops-1 single-chain Gnosis
       cutover a free user's chain flips to 100 with **zero client release** —
       the relay env change propagates automatically.
    2. **Legacy tier->chain map** — graceful fallback for an older relay that
       does not yet emit the field (the field is additive / non-breaking):
       ``tier == 'pro'`` -> Gnosis (100), otherwise Base Sepolia (84532).

    A malformed ``chain_id`` (missing, null, string, float, bool, ``<= 0``)
    is ignored and falls through to the tier map rather than signing a UserOp
    for a garbage chain.
    """
    if isinstance(payload, dict):
        raw = payload.get("chain_id")
        # ``bool`` is a subclass of ``int`` — exclude True/False explicitly.
        if isinstance(raw, int) and not isinstance(raw, bool) and raw > 0:
            return raw
        if payload.get("tier") == "pro":
            return DEFAULT_CHAIN_ID_PRO
    return DEFAULT_CHAIN_ID_FREE


#: Process-wide: at most one DataEdge re-read per this many seconds (internal#871).
DATA_EDGE_REFETCH_MIN_INTERVAL_S: float = 60.0
_LAST_DATA_EDGE_REFETCH: Optional[float] = None


def _data_edge_from_billing(payload: object) -> Optional[str]:
    """Resolve the authoritative DataEdge address from ``/v1/billing/status``.

    The relay reports ``data_edge_address`` for the wallet's environment+chain
    (root fix #366) — e.g. the isolated staging Gnosis DataEdge differs from
    prod's. Returns ``None`` when the field is absent or malformed, in which
    case callers fall back to the core's default DataEdge (correct for prod).
    Only a syntactically valid ``0x``-prefixed 20-byte hex string is accepted;
    a bad value is ignored rather than risking writes to a wrong contract.
    """
    if isinstance(payload, dict):
        raw = payload.get("data_edge_address")
        if isinstance(raw, str):
            s = raw.strip()
            if (
                s.startswith("0x")
                and len(s) == 42
                and all(c in "0123456789abcdefABCDEF" for c in s[2:])
            ):
                return s
    return None


def _data_edge_address_env_override() -> Optional[str]:
    """Read the operator's explicit ``TOTALRECLAW_DATA_EDGE_ADDRESS`` escape
    hatch, if set.

    Mirrors the TS clients' env override (``skill/plugin/config.ts``
    ``CONFIG.dataEdgeAddress``, ``mcp/src/subgraph/chain-config.ts``
    ``buildSubgraphOverrides``) — but this is a NEW capability for the
    Python client (#619): prior to this fix, ``totalreclaw`` had no env
    var at all for the DataEdge contract, so a billing-fetch failure had
    no operator-controlled remediation other than "wait and retry".

    Scope note: this is currently consulted ONLY on the billing-fetch
    *failure* path (see :meth:`TotalReclaw.resolve_chain_id`), not as a
    general env > billing > default precedence — a successful billing
    response's ``data_edge_address`` still wins when the relay is
    reachable. Widening this to full precedence (matching the TS clients)
    is a separate, larger change; out of scope for this fail-closed fix.
    """
    raw = os.environ.get("TOTALRECLAW_DATA_EDGE_ADDRESS")
    if raw is None:
        return None
    s = raw.strip()
    return s or None


class BundleDataEdgeUnresolvedError(RuntimeError):
    """Raised when a bundle-mode client cannot confirm the target DataEdge.

    Bundle-mode clients (:meth:`TotalReclaw.from_bundle`) have no local
    source of truth for the environment-specific DataEdge contract — only
    the relay's ``/v1/billing/status`` response carries it (#366). If that
    fetch fails (network error, timeout, non-200) and no
    ``TOTALRECLAW_DATA_EDGE_ADDRESS`` override is set, silently proceeding
    would fall through to ``totalreclaw_core``'s hardcoded DEFAULT
    DataEdge, which is the **production** contract
    (``0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca``) — writing a
    staging/self-hosted host's facts onto the production vault. This is
    the exact failure class confirmed live 2026-08-03 (S1, tx
    ``0xa70c3402…``), for the *skipped-call* variant (#591). This
    exception closes the *failed-call* variant (#619): bundle mode has no
    legacy install base, so failing closed here is safe — a mnemonic-mode
    client keeps its pre-existing best-effort fallback (with a loud
    warning) since retained back-compat outweighs the risk for that
    population.
    """


def _drop_copy_note(client, fact_id: str) -> None:
    """Before a rewrite removes ``fact_id``: a replacement must not reuse it,
    also while the vault still shows it (#887)."""
    try:
        ledger_for(client).drop_copy(_fact_ids.own_payload_id(client._wallet_address, fact_id))
    except ValueError:  # not this account's id: the rewrite refuses it
        pass


def _ledger_rename(client, fact_id: str, result, pinned) -> None:
    """Keep the store-time write gate's ledger in step with a rewrite
    (pin / unpin / retype / set_scope tombstone ``fact_id`` and write a new
    id with the same text)."""
    try:
        if isinstance(result, dict) and result.get("success") and result.get("new_fact_id"):
            # The rewrite reports the payload id of the fact it tombstoned.
            fact_id = str(result.get("fact_id") or fact_id)
            ledger_for(client).rename(fact_id, str(result["new_fact_id"]), pinned=pinned)
            view_cache_for(client).rename(fact_id, str(result["new_fact_id"]), pinned=pinned)
    except Exception:  # never fail a mutation over the ledger
        pass


def _get_eoa_account(mnemonic: str):
    """Derive the EOA (externally-owned account) from a BIP-39 mnemonic.

    Returns the full ``LocalAccount`` so callers can access both address and
    private key.
    """
    return account_from_phrase(mnemonic.strip())


def _get_eoa_address(mnemonic: str) -> str:
    """Derive the EOA address from a BIP-39 mnemonic."""
    return _get_eoa_account(mnemonic).address


async def _query_smart_account_for_owner(
    eoa_address: str, rpc_url: str, timeout: float = 15.0
) -> Optional[str]:
    """``SimpleAccountFactory.getAddress(owner, 0)`` via ``eth_call``.

    Returns the lowercased Smart Account address, or ``None`` when the RPC
    answers with an empty / malformed result. Network errors propagate.

    Factory: 0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985 (v0.7)
    Method: getAddress(address owner, uint256 salt) view returns (address)
    """
    import httpx

    # ABI-encode: getAddress(address,uint256)
    # keccak256("getAddress(address,uint256)")[:4] = 0x8cb84e18
    selector = "8cb84e18"

    # Pad owner address to 32 bytes and salt (0) to 32 bytes
    owner_padded = eoa_address.lower().replace("0x", "").zfill(64)
    salt_padded = "0" * 64

    calldata = f"0x{selector}{owner_padded}{salt_padded}"

    async with httpx.AsyncClient(timeout=timeout) as client:
        resp = await client.post(
            rpc_url,
            json={
                "jsonrpc": "2.0",
                "method": "eth_call",
                "params": [
                    {"to": SIMPLE_ACCOUNT_FACTORY, "data": calldata},
                    "latest",
                ],
                "id": 1,
            },
        )
        # Result is an ABI-encoded address (32 bytes, last 20 bytes).
        return _parse_factory_result(resp.json().get("result", ""))


class SmartAccountLookupError(RuntimeError):
    """The Smart Account address could not be resolved (RPC error, empty or
    malformed answer).

    Retryable: nothing was cached and nothing was written. The EOA address is
    NEVER a substitute for the Smart Account: the EOA has no code, so a write
    sent from it fails, and a read keyed on it returns nothing (internal#679).
    """


# The factory (SimpleAccountFactory v0.7) is deployed at the same address on
# Gnosis (chain 100) and Base Sepolia (84532) and ``getAddress(owner, 0)`` is a
# pure CREATE2 view, so every endpoint below returns the same Smart Account for
# a given owner (verified with a dummy owner on both chains, 2026-11-26). The
# chain queried only changes reachability, never the answer.
SA_RPC_ENV = "TOTALRECLAW_SA_RPC_URL"
_SA_RPC_FALLBACKS = (
    "https://rpc.gnosischain.com",  # product chain (userop.py maps 100 to this)
    "https://sepolia.base.org",
)
_SA_ATTEMPT_TIMEOUT = 8.0  # seconds per endpoint
_SA_TOTAL_TIMEOUT = 20.0  # seconds across all endpoints


def _smart_account_rpc_urls(rpc_url: Optional[str] = None) -> list[str]:
    """Ordered RPC endpoints: explicit/configured first, then the fallbacks."""
    urls: list[str] = []
    for u in (rpc_url, os.environ.get(SA_RPC_ENV, "").strip() or None, *_SA_RPC_FALLBACKS):
        if u and u not in urls:
            urls.append(u)
    return urls


def is_eoa_address(mnemonic: str, address: object) -> bool:
    """True when ``address`` is the phrase's own EOA (case-insensitive).

    A cached "Smart Account" equal to the EOA is a leftover of the pre-#679
    fallback and must never be trusted.
    """
    if not isinstance(address, str):
        return False
    return address.strip().lower() == _get_eoa_address(mnemonic).lower()


def _parse_factory_result(result: object) -> Optional[str]:
    """The address from a ``getAddress`` answer, or ``None`` when malformed.

    Needs a ``0x`` hex string of at least 66 chars (32-byte word) whose last
    40 hex chars are a non-zero address.
    """
    if not isinstance(result, str) or len(result) < 66 or not result.startswith("0x"):
        return None
    tail = result[-40:]
    if not re.fullmatch(r"[0-9a-fA-F]{40}", tail) or int(tail, 16) == 0:
        return None
    if not re.fullmatch(r"0x[0-9a-fA-F]+", result):
        return None
    return ("0x" + tail).lower()


def _endpoint_label(url: str) -> str:
    from urllib.parse import urlsplit

    return urlsplit(url).hostname or "unknown-host"


async def _query_one_endpoint(
    eoa_address: str, url: str
) -> "tuple[Optional[str], Optional[BaseException]]":
    """(address, None) on a usable answer; (None, error-or-None) otherwise.
    Logs the host and exception class only (never the owner or the phrase)."""
    try:
        address = await _query_smart_account_for_owner(
            eoa_address, url, timeout=_SA_ATTEMPT_TIMEOUT
        )
    except Exception as err:  # network error, bad JSON, timeout
        logger.warning(
            "Smart Account lookup: endpoint %s failed (%s)",
            _endpoint_label(url), type(err).__name__,
        )
        return None, err
    if address is None or address == eoa_address.lower():
        # An answer equal to the owner EOA is never a Smart Account.
        logger.warning(
            "Smart Account lookup: endpoint %s returned no usable address",
            _endpoint_label(url),
        )
        return None, None
    return address, None


async def _lookup_over_endpoints(eoa_address: str, urls: list[str]) -> Optional[str]:
    """Query the first two usable endpoints concurrently.

    Two answers must agree (else :class:`SmartAccountLookupError`); one
    answer is accepted. The next endpoint is only tried while fewer than two
    have answered, in order (configured endpoint first).
    """
    answers: list[str] = []
    last_err: Optional[BaseException] = None
    remaining = list(urls)
    while remaining and len(answers) < 2:
        batch = remaining[: 2 - len(answers)]
        remaining = remaining[len(batch):]
        for address, err in await asyncio.gather(
            *(_query_one_endpoint(eoa_address, u) for u in batch)
        ):
            if address is not None:
                answers.append(address)
            elif err is not None:
                last_err = err
    if len(set(answers)) > 1:
        raise SmartAccountLookupError("Smart Account lookup: endpoints disagree")
    if answers:
        return answers[0]
    if last_err is not None:
        raise last_err
    return None


async def _derive_smart_account_for_owner(eoa_address: str, rpc_url: Optional[str] = None) -> str:
    """Smart Account for a known owner EOA (bundle mode has no phrase).

    Tries the configured endpoint (``rpc_url`` or ``TOTALRECLAW_SA_RPC_URL``),
    then Gnosis, then Base Sepolia, within a bounded total time; the first two
    usable answers must agree. Fails closed: raises
    :class:`SmartAccountLookupError`, never returns the EOA.
    """
    urls = _smart_account_rpc_urls(rpc_url)
    try:
        address = await asyncio.wait_for(
            _lookup_over_endpoints(eoa_address, urls), timeout=_SA_TOTAL_TIMEOUT
        )
    except SmartAccountLookupError:
        raise
    except asyncio.TimeoutError as err:
        raise SmartAccountLookupError(
            "Smart Account lookup timed out; try again shortly"
        ) from err
    except Exception as err:
        raise SmartAccountLookupError(
            f"Smart Account lookup failed ({type(err).__name__}); try again shortly"
        ) from err
    if address is None:
        raise SmartAccountLookupError(
            "Smart Account lookup returned no usable address from any RPC; try again shortly"
        )
    return address


async def _derive_smart_account_address(mnemonic: str, rpc_url: Optional[str] = None) -> str:
    """Derive the CREATE2 Smart Account address by querying the factory contract.

    Calls SimpleAccountFactory.getAddress(owner, 0) via eth_call; matches the
    `toSimpleSmartAccount` logic in permissionless/viem. Fails closed: raises
    :class:`SmartAccountLookupError` and never returns the EOA address
    (callers that need the EOA call :func:`_get_eoa_address` explicitly).
    """
    return await _derive_smart_account_for_owner(_get_eoa_address(mnemonic), rpc_url)


async def derive_smart_account_address_strict(
    mnemonic: str, rpc_url: Optional[str] = None
) -> Optional[str]:
    """Like :func:`_derive_smart_account_address` but returns ``None`` on ANY
    failure instead of raising: for callers that only *report* the address
    (e.g. the pair ``ack`` frame, which the relay uses to look up billing) and
    must simply omit it when unknown. Never returns the EOA address.
    """
    try:
        return await _derive_smart_account_address(mnemonic, rpc_url)
    except Exception:
        return None


class BatchIds(list):
    """What :meth:`TotalReclaw.remember_batch` returns: the ids of the stored
    facts, in input order (a plain ``list[str]``), plus ``batch_results``.

    ``batch_results`` has one entry per input fact, in input order: the fact
    id, or ``None`` when that fact was not stored (its group was skipped as a
    duplicate). The list itself is shorter than the input whenever a fact was
    skipped, so pair ids with input facts through ``batch_results``, never by
    position in the list (#751). ``RelayWriteQuotaExceeded.batch_results``
    has the same shape for a batch the quota interrupted.
    """

    def __init__(self, ids=(), batch_results=None):
        super().__init__(ids)
        self.batch_results: list[Optional[str]] = (
            list(batch_results) if batch_results is not None else list(self)
        )


class BatchStoreError(RuntimeError):
    """:meth:`TotalReclaw.remember_batch` could not store one or more groups,
    for a reason other than the write quota (#753).

    Other groups may have been stored before or after the failure.
    ``batch_results`` says which, in the same shape as
    :attr:`BatchIds.batch_results`: one entry per input fact, its id when it
    was stored and ``None`` when it was not. It is a ``RuntimeError``, so
    existing ``except RuntimeError`` handlers keep working.

    #646/#650: two more outcomes, both about facts whose ``batch_results``
    entry is ``None``:

    * ``unsent``: input positions whose group ended BEFORE anything reached the
      bundler (an earlier write of the account is still unresolved, the account
      was busy, the deadline ran out). Nothing was debited; sending them again
      later is safe.
    * ``maybe_ops``: one dict per group whose op WAS sent but whose fate is
      unknown (``hashes``, ``nonce``, ``sent_block``, ``fact_ids``,
      ``indices`` = input positions). The facts MAY be stored: record them in
      the write ledger and resolve the op with :meth:`TotalReclaw.resolve_maybe_op`
      before any re-send.
    """

    def __init__(
        self,
        message: str,
        batch_results: list[Optional[str]],
        *,
        unsent: Optional[list[int]] = None,
        maybe_ops: Optional[list[dict]] = None,
        not_stored: Optional[list[int]] = None,
        refused: Optional[list[int]] = None,
    ):
        super().__init__(message)
        #: Positions whose group failed with proof that nothing was stored
        #: (the op reverted or was dropped). Unlike ``unsent``, sending again
        #: counts as a try (#1063).
        self.not_stored: list[int] = list(not_stored or [])
        #: The part of ``unsent`` where every build of the group was refused:
        #: the cause can be one of its facts, not the account or the network.
        self.refused: list[int] = list(refused or [])
        self.batch_results: list[Optional[str]] = list(batch_results)
        self.unsent: list[int] = list(unsent or [])
        self.maybe_ops: list[dict] = [dict(m) for m in (maybe_ops or [])]


def batch_outcome_flags(outcome: object) -> tuple[list[int], list[dict]]:
    """``(unsent_positions, maybe_ops)`` of a ``remember_batch`` outcome (a
    :class:`BatchStoreError`, or an error raised ``from`` one). Empty for any
    other outcome."""
    for obj in (outcome, getattr(outcome, "__cause__", None)):
        if isinstance(obj, BatchStoreError):
            return list(obj.unsent), [dict(m) for m in obj.maybe_ops]
    return [], []


def per_fact_results(outcome: object, n: int) -> list[Optional[str]]:
    """One entry per fact submitted to :meth:`TotalReclaw.remember_batch`:
    its id when it was stored, else ``None``. Always *n* entries.

    *outcome* is what the call returned, or the error it raised. A
    :class:`BatchIds`, a :class:`BatchStoreError` (#753) and a
    ``RelayWriteQuotaExceeded`` (#747) carry ``batch_results``. A plain list
    (a stub client's return value) is taken as already lined up with the
    input. An error raised ``from`` one of those keeps its outcome:
    ``run_sync`` re-raises a batch error that mentions interpreter shutdown
    as a new ``InterpreterShutdownError`` (#777). Any other error counts as
    nothing stored.
    """
    results = getattr(outcome, "batch_results", None)
    if results is None and isinstance(outcome, BaseException):
        results = getattr(outcome.__cause__, "batch_results", None)
    if not isinstance(results, list):
        results = list(outcome) if isinstance(outcome, (list, tuple)) else []
    return list(results[:n]) + [None] * (n - len(results))


class TotalReclaw:
    """High-level TotalReclaw client with remember/recall/forget/export/status.

    The wallet_address is the CREATE2 Smart Account address. If not provided,
    call `await client.resolve_address()` before using remember/recall/forget/export
    to derive it via an RPC call to the SimpleAccountFactory contract.

    Parameters
    ----------
    recovery_phrase : str
        BIP-39 12-word recovery phrase (preferred name).
    server_url : str
        Relay server URL (preferred name, default: ``https://api.totalreclaw.xyz``).
    mnemonic : str
        Deprecated alias for ``recovery_phrase``.
    relay_url : str
        Deprecated alias for ``server_url``.
    wallet_address : str, optional
        Pre-resolved Smart Account address.
    is_test : bool
        Send ``X-TotalReclaw-Test: true`` header.
    session_id : str, optional
        Session tag forwarded to the relay as ``X-TotalReclaw-Session`` for
        Axiom log tracing. If not provided, falls back to the
        ``TOTALRECLAW_SESSION_ID`` env var. Useful for QA runs that want
        session-scoped relay logs.
    """

    def __init__(
        self,
        recovery_phrase: Optional[str] = None,
        server_url: Optional[str] = None,
        wallet_address: Optional[str] = None,
        is_test: bool = False,
        *,
        mnemonic: Optional[str] = None,
        relay_url: Optional[str] = None,
        session_id: Optional[str] = None,
        suppress_welcome: bool = False,
    ):
        resolved_mnemonic = recovery_phrase or mnemonic
        if not resolved_mnemonic:
            # First-run welcome: surface the plugin 3.3.0-parity welcome
            # + branch question before the ``recovery_phrase is required``
            # error. Users who hit this path on a clean machine get a
            # pointer to ``hermes setup`` rather than a bare traceback.
            # ``maybe_emit_welcome`` is a no-op if the flag is set or if
            # the sentinel file says we've already onboarded / shown
            # the welcome before.
            if not suppress_welcome:
                try:
                    from .onboarding import maybe_emit_welcome
                    maybe_emit_welcome(relay_url=server_url or relay_url)
                except Exception:  # pragma: no cover — defensive
                    pass
            raise ValueError("recovery_phrase is required")
        self._mnemonic = resolved_mnemonic.strip()
        # #926: a wrong checksum, or a form the EOA library cannot read.
        problem = phrase_problem(self._mnemonic)
        if problem:
            raise ValueError(problem)
        self._keys = derive_keys_from_mnemonic(self._mnemonic)
        self._lsh_seed = derive_lsh_seed(self._mnemonic, self._keys.salt)
        self._lsh_hasher: Optional[LSHHasher] = None
        self._auth_key_hex = self._keys.auth_key.hex()
        resolved_url = server_url or relay_url or _default_relay_url()
        self._relay_url = resolved_url

        # Derive EOA account (address + private key) for UserOp signing.
        #
        # ``_signing_priv_key`` is the naming cred-13 planned over a
        # deprecation cycle (phase2-implementation-spec.md P2-7):
        # ``_eoa_private_key`` becomes an actively misleading name the
        # moment ``session-key`` signing exists (Phase 3) — under that mode
        # the signing key is a fresh CSPRNG key, not the EOA's. Aliased via
        # the ``_eoa_private_key`` property below for one minor release.
        eoa_acct = _get_eoa_account(self._mnemonic)
        self._eoa_address: str = eoa_acct.address
        self._signing_priv_key: bytes = bytes(eoa_acct.key)

        # Store Smart Account address. If provided at construction time, mark as
        # resolved. Otherwise, leave as None — callers MUST call
        # ``await client.resolve_address()`` (or any remember/recall/forget/export,
        # which lazily triggers resolution) before reading ``.wallet_address``.
        # We intentionally do NOT fall back to the EOA placeholder here: silently
        # exposing the EOA misled QA tooling in v2.0.0 into querying the subgraph
        # with the wrong address. See DIAG-PYTHON-V2-20260418.md.
        if wallet_address is not None and wallet_address.strip().lower() == self._eoa_address.lower():
            # internal#679: a "Smart Account" equal to the EOA is a leftover of
            # the old RPC-failure fallback. Never trust it: resolve over RPC.
            logger.warning(
                "wallet_address equals the EOA address; ignoring it and resolving the Smart Account"
            )
            wallet_address = None
        if wallet_address is not None:
            self._wallet_address: Optional[str] = wallet_address.lower()
            self._address_resolved = True
        else:
            self._wallet_address = None
            self._address_resolved = False
        self._relay = RelayClient(
            relay_url=resolved_url,
            auth_key_hex=self._auth_key_hex,
            wallet_address=self._wallet_address,
            is_test=is_test,
            session_id=session_id,
        )
        self._registered = False
        # Chain ID is auto-detected from billing tier on first write. Pro
        # tier -> Gnosis (100); otherwise free-tier Base Sepolia (84532).
        # Matches the MCP behavior (mcp/src/index.ts ~346). The former
        # TOTALRECLAW_CHAIN_ID env var was removed in the v1 cleanup; no
        # user override is exposed here.
        self._chain_id: int = DEFAULT_CHAIN_ID_FREE
        self._chain_id_resolved: bool = False
        # Relay-authoritative DataEdge for this environment (#366), captured
        # from /v1/billing/status alongside chain_id. None -> the core's
        # default DataEdge (correct for prod). Set for chain/env-isolated
        # environments such as the staging Gnosis DataEdge.
        self._data_edge_address: Optional[str] = None
        # internal#871: provenance (env override) and the in-flight re-read.
        self._data_edge_from_env: bool = False
        self._data_edge_refetch: Optional[asyncio.Task] = None
        # #619 — did the LAST resolve_chain_id() billing fetch actually
        # fail (network error / timeout / non-200), as opposed to
        # succeeding with a payload that simply omits data_edge_address
        # (an older relay — that's a legitimate "use the prod default"
        # case, not a failure)? Only the FAILURE case triggers the bundle-
        # mode fail-closed guard and the mnemonic-mode warning below.
        self._billing_fetch_failed: bool = False

    @classmethod
    def from_bundle(
        cls,
        bundle: DerivedBundle,
        *,
        server_url: Optional[str] = None,
        is_test: bool = False,
        session_id: Optional[str] = None,
    ) -> "TotalReclaw":
        """Construct a client from a ``derived-bundle-v1`` credential bundle.

        No mnemonic anywhere: ``self._mnemonic`` is ``None`` for the
        lifetime of the returned client, and no code path here attempts to
        reconstruct one (derived-bundle-v1.md §4.6 point 1).

        Bypasses ``__init__`` (``cls.__new__``) rather than deriving a fake
        mnemonic path through it — the whole point of bundle mode is that a
        mnemonic never exists in this process.

        A bundle-configured client is byte-identical, on the same vault, to
        a mnemonic-configured one for every read/write the vault keys drive:
        same ``auth_key_hash``, same ciphertext (fixed nonce), same blind
        indices, same content fingerprints, same 20 LSH buckets — because
        both draw those keys from ``self._keys`` /``self._lsh_seed``, and
        this constructor populates those directly from ``bundle.vault``
        rather than re-deriving them.

        ``wallet_address`` resolves immediately from ``bundle.account`` — no
        RPC round-trip — since the bundle already carries a
        provisioning-time-authoritative Smart Account address (§4.6 point
        3: never re-derive from an owner EOA that may be absent under
        ``session-key``).

        ``chain_id`` is **seeded** (not eagerly resolved) from
        ``bundle.account.chain_id`` and left for the normal lazy
        ``resolve_chain_id()`` path (same mechanism mnemonic-mode already
        uses, triggered on the first ``remember``/``recall``/etc. via
        ``_ensure_chain_id``) to confirm on first write. This was
        eager-resolved in an earlier revision of this method — found to be
        a live bug in Option E Phase 2 staging E2E (2026-08-03, S1): a
        bundle client never called the billing endpoint, so
        ``_data_edge_address`` stayed ``None`` and every write silently
        targeted core's built-in **production** DataEdge default even
        while running against the staging relay, because a bundle client
        has no other source for the environment-specific DataEdge override
        the relay's ``/v1/billing/status`` response carries. The billing
        call's own fallback path (``_chain_id_fallback``) now returns
        whatever ``self._chain_id`` already is — the bundle's own
        authoritative value — rather than unconditionally overwriting it
        with the free-tier default, so a bundle client degrades gracefully
        (network-resilient, same as mnemonic mode) rather than picking a
        wrong DEFAULT on a billing-endpoint failure.

        Only ``signing.kind == "owner-eoa"`` is supported — Phase 2's
        shipping configuration. ``session-key`` bundles are parsed and
        validated fine at the core layer (forward-compatible schema), but
        this client cannot yet configure from one; that lands with the
        signing-delegation phase. Raises ``ValueError`` rather than
        guessing or silently downgrading to ``owner-eoa`` semantics.
        """
        if bundle.signing.kind != "owner-eoa":
            raise ValueError(
                f"TotalReclaw.from_bundle: signing.kind={bundle.signing.kind!r} "
                "is not supported yet — session-key signing requires the "
                "signing-delegation phase. Only 'owner-eoa' bundles can "
                "configure a client today."
            )

        self = cls.__new__(cls)

        self._mnemonic = None
        # Bundle mode never carries `salt` (derived-bundle-v1.md §4.5 — it
        # is an intermediate of derivation with no consumer once the four
        # vault keys exist). `DerivedKeys.salt` is read in exactly one place
        # in this module: `register()`, which bundle-mode clients must never
        # call (see below) — so an empty placeholder here is never read.
        self._keys = DerivedKeys(
            salt=b"",
            auth_key=bundle.vault.auth_key,
            encryption_key=bundle.vault.encryption_key,
            dedup_key=bundle.vault.dedup_key,
        )
        self._lsh_seed = bundle.vault.lsh_seed
        self._lsh_hasher: Optional[LSHHasher] = None
        self._auth_key_hex = self._keys.auth_key.hex()
        resolved_url = server_url or _default_relay_url()
        self._relay_url = resolved_url

        # The bundle's signing key occupies the same slot mnemonic-mode's
        # EOA fills: it is the Smart Account `owner`, used to sign UserOps.
        # Naming matches __init__'s cred-13 rename (see `_signing_priv_key`
        # there) — bundle mode never had the old, misleading name to begin
        # with.
        self._signing_priv_key: bytes = bundle.signing.private_key
        self._eoa_address: str = bundle.signing.address

        # account.smart_account is already resolved — no RPC round-trip —
        # unless it equals the owner EOA (core accepts that, but it is a
        # leftover of the pre-#679 fallback: the EOA has no code). Then it is
        # never used: the address is re-resolved over RPC on first use and
        # fails closed if the lookup fails.
        if bundle.account.smart_account.strip().lower() == bundle.signing.address.strip().lower():
            logger.warning(
                "bundle account.smart_account equals the owner EOA; ignoring it "
                "and resolving the Smart Account over RPC"
            )
            self._wallet_address: Optional[str] = None
            self._address_resolved = False
        else:
            self._wallet_address = bundle.account.smart_account.lower()
            self._address_resolved = True

        self._relay = RelayClient(
            relay_url=resolved_url,
            auth_key_hex=self._auth_key_hex,
            wallet_address=self._wallet_address,
            is_test=is_test,
            session_id=session_id,
        )
        self._registered = False

        # account.chain_id is only a SEED, not a resolved value — see the
        # docstring above. resolve_chain_id() runs the normal billing
        # lookup lazily on first write, which is what populates
        # _data_edge_address (never known from the bundle itself).
        self._chain_id: int = bundle.account.chain_id
        self._chain_id_resolved: bool = False
        self._data_edge_address: Optional[str] = None
        # internal#871: provenance (env override) and the in-flight re-read.
        self._data_edge_from_env: bool = False
        self._data_edge_refetch: Optional[asyncio.Task] = None
        # #619 — see the matching field in __init__ for the full contract.
        self._billing_fetch_failed: bool = False

        return self

    async def resolve_address(self) -> str:
        """Resolve the CREATE2 Smart Account address via RPC.

        Must be called before remember/recall/forget/export if wallet_address
        was not provided at construction time. Also called automatically by
        remember/recall/forget/export via ``_ensure_address``.
        """
        if self._address_resolved and self._wallet_address is not None:
            return self._wallet_address

        if self._mnemonic is not None:
            self._wallet_address = await _derive_smart_account_address(self._mnemonic)
        else:  # bundle mode: only the owner EOA is known
            self._wallet_address = await _derive_smart_account_for_owner(self._eoa_address)
        self._address_resolved = True
        # Hand the resolved address to the relay through its explicit setter
        # rather than mutating its private ``_wallet_address`` across the seam.
        self._relay.set_wallet_address(self._wallet_address)
        return self._wallet_address

    async def _ensure_address(self) -> None:
        """Lazily resolve the Smart Account address if not yet done."""
        if not self._address_resolved:
            await self.resolve_address()
        if self._wallet_address is not None:
            # internal#871: lets the write path ask for the current DataEdge
            # after a sponsorship rejection (idempotent, weakly held).
            register_data_edge_refresher(self._wallet_address, self._refresh_data_edge_address)

    async def _refresh_data_edge_address(self, used: Optional[str]) -> Optional[str]:
        """Current DataEdge address after the relay rejected a write at the
        sponsor stage (``sponsorship_call_not_allowed``), or ``None``.

        A running client keeps the ``data_edge_address`` it read at start; after
        a DataEdge switch every write is refused until restart (internal#871).

        * The address in use (``used``) is no longer the client's own: another
          write already updated the client; return the client's address, no fetch.
        * The client's address came from ``TOTALRECLAW_DATA_EDGE_ADDRESS``
          (provenance, not merely the variable being set): raise
          :class:`~totalreclaw.userop.DataEdgeOverrideInUse` (no re-read; the
          caller adds a hint).
        * A re-read of this client is in flight (another write's rejection):
          await it and use its result.
        * Otherwise re-read ``/v1/billing/status`` (never cached), at most once
          per 60 s per process, store the new address on the client (the Hermes
          shared state holds this client, so every later write uses it) and
          return it. ``None`` (original error stands): address unchanged, fetch
          failed, or the 60 s window is still open.
        """
        cur = self._data_edge_address
        if cur and used and cur.lower() != used.lower():
            return cur
        if self._data_edge_from_env:
            raise DataEdgeOverrideInUse()
        loop = asyncio.get_running_loop()
        task = self._data_edge_refetch
        if task is None or task.done() or task.get_loop() is not loop:
            global _LAST_DATA_EDGE_REFETCH
            now = time.monotonic()
            if (
                _LAST_DATA_EDGE_REFETCH is not None
                and now - _LAST_DATA_EDGE_REFETCH < DATA_EDGE_REFETCH_MIN_INTERVAL_S
            ):
                return None
            _LAST_DATA_EDGE_REFETCH = now
            task = self._data_edge_refetch = loop.create_task(self._fetch_data_edge_address(used))
        new = await asyncio.shield(task)
        if new is None or (used and new.lower() == used.lower()):
            return None
        return new

    async def _fetch_data_edge_address(self, used: Optional[str]) -> Optional[str]:
        """One uncached billing read; sets the client's address when it changed.

        Only the DataEdge address is refreshed: ``chain_id`` is NOT re-read
        here (single-chain today; a chain move needs a new client)."""
        await self._ensure_address()
        sa = self._wallet_address
        headers: dict[str, str] = {
            "Authorization": f"Bearer {self._auth_key_hex}",
            "X-TotalReclaw-Client": _client_header_value(self._relay.client_id),
        }
        if self._relay.session_id:
            headers["X-TotalReclaw-Session"] = self._relay.session_id
        try:
            async with _httpx.AsyncClient(timeout=CHAIN_ID_AUTODETECT_TIMEOUT_SECONDS) as http:
                resp = await http.get(
                    f"{self._relay.relay_url.rstrip('/')}/v1/billing/status",
                    params={"wallet_address": sa},
                    headers=headers,
                )
            if resp.status_code != 200:
                return None
            new = _data_edge_from_billing(resp.json())
        except Exception:
            return None
        if new is None or (used and new.lower() == used.lower()):
            return None
        logger.warning(
            "TotalReclaw: the relay rejected a write (sponsorship_call_not_allowed); "
            "the DataEdge changed from %s to %s. Using the new address.", used, new,
        )
        self._data_edge_address = new
        self._data_edge_from_env = False
        return new

    async def _ensure_registered(self) -> None:
        """Register auth key with relay if not yet done (idempotent).

        Without this, all relay queries return 401. The relay returns 200
        for already-registered users, so this is safe to call on every startup.

        Bundle-mode no-op: a bundle-configured client (``self._mnemonic is
        None``) never calls ``register()`` here — the vault is registered
        by the provisioning origin, which holds the root and is the only
        party able to register correctly (derived-bundle-v1.md §4.5,
        normative rule). This is a silent skip, not the loud failure
        ``register()`` itself raises when called directly: the internal
        auto-registration check's whole job is "make sure remember/recall/
        etc. can proceed", and in bundle mode that's already guaranteed by
        construction — there is nothing to retry or surface here.
        """
        if self._registered:
            return
        if self._mnemonic is None:
            return
        try:
            await self.register()
        except Exception:
            # Best-effort — relay may be unreachable; will retry on next call.
            pass

    async def resolve_chain_id(self) -> int:
        """Auto-detect the target chain ID from ``/v1/billing/status``.

        Makes a best-effort ``GET /v1/billing/status?wallet_address=<sa>``
        call and resolves the chain via :func:`_chain_id_from_billing`:

        * **Authoritative ``chain_id``** from the relay is consumed verbatim
          when present (root fix #364 / totalreclaw-relay#21). This decouples
          chain selection from a hardcoded tier map, so the ops-1 single-chain
          Gnosis cutover flips free users to chain 100 with **no client
          release** — the relay env change propagates automatically.
        * **Tier-map fallback** for an older relay that does not yet emit the
          field: ``tier == "pro"`` -> 100 (Gnosis), otherwise 84532 (Base
          Sepolia). Mirrors the MCP behavior (``mcp/src/index.ts`` ~346);
          the MCP/TS client needs an equivalent ``chain_id`` upgrade.

        Errors from the billing endpoint (network, auth, malformed JSON)
        are swallowed — we fall back to the free-tier chain so the client
        is usable offline. The result is cached on the client for the
        lifetime of the instance.

        Without authoritative resolution, Pro users' Python writes were
        signed for Base Sepolia but the relay routed them to Gnosis,
        producing silent AA23 failures (QA-V1CLEAN-VPS-20260418 Bug #11);
        post-ops-1 the same failure would hit free users.

        **#619 — DataEdge fail-closed for bundle mode.** A billing-fetch
        FAILURE (network error, timeout, non-200 — as opposed to a
        successful response that simply omits ``data_edge_address``, an
        old-relay case that is a legitimate "use the prod default")
        leaves ``self._data_edge_address`` at ``None``. For a bundle-mode
        client (``self._mnemonic is None``) that means every write helper
        in ``userop.py`` would silently fall through to
        ``totalreclaw_core``'s hardcoded PRODUCTION DataEdge default —
        the exact S1 junk-fact class (tx ``0xa70c3402…``, 2026-08-03),
        this time via the *failed*-call path rather than the *skipped*-
        call path #591 already closed. Bundle mode has no legacy install
        base, so this method now fails closed for it: it raises
        :class:`BundleDataEdgeUnresolvedError` instead of resolving,
        unless ``TOTALRECLAW_DATA_EDGE_ADDRESS`` is set (the operator's
        explicit escape hatch). Raising happens *before*
        ``self._chain_id_resolved`` is set, so a later retry (relay comes
        back up, or the operator sets the env var) gets a clean second
        attempt rather than being stuck with a poisoned "resolved" state.

        Mnemonic-mode behavior is intentionally UNCHANGED (pre-existing
        #439 semantics: proceed with the core's default DataEdge) — except
        it now logs a loud ``logger.warning`` naming the production
        default whenever this fallback engages, so the risk is at least
        visible instead of silent.
        """
        if self._chain_id_resolved:
            return self._chain_id
        await self._ensure_address()
        sa = self._wallet_address
        assert sa is not None

        # Use a short-lived httpx client — don't touch the RelayClient's
        # per-loop cache since this runs very early (before register).
        relay_url = self._relay.relay_url.rstrip("/")
        billing_url = f"{relay_url}/v1/billing/status"
        headers: dict[str, str] = {
            "Authorization": f"Bearer {self._auth_key_hex}",
            "X-TotalReclaw-Client": _client_header_value(self._relay.client_id),
        }
        session_id = self._relay.session_id
        if session_id:
            headers["X-TotalReclaw-Session"] = session_id

        billing_fetch_failed = False
        try:
            async with _httpx.AsyncClient(
                timeout=CHAIN_ID_AUTODETECT_TIMEOUT_SECONDS,
            ) as http:
                resp = await http.get(
                    billing_url,
                    params={"wallet_address": sa},
                    headers=headers,
                )
            if resp.status_code == 200:
                payload = resp.json()
                self._chain_id = _chain_id_from_billing(payload)
                self._data_edge_address = _data_edge_from_billing(payload)
                self._data_edge_from_env = False
            else:
                billing_fetch_failed = True
                self._chain_id = self._chain_id_fallback()
        except Exception:
            # Best-effort — network, timeout, or auth issues all fall back
            # to a safe default. Matches the MCP "silently default" contract
            # (mcp/src/index.ts line ~371) for mnemonic-mode clients, whose
            # fallback IS DEFAULT_CHAIN_ID_FREE (the __init__-seeded value —
            # see _chain_id_fallback). A bundle-configured client (P2-7,
            # #581) falls back to the bundle's own account.chain_id instead:
            # it already carries authoritative knowledge of which chain its
            # facts are addressed on, and defaulting THAT away to Base
            # Sepolia would target the wrong chain outright, not just the
            # wrong environment's DataEdge.
            billing_fetch_failed = True
            self._chain_id = self._chain_id_fallback()

        self._billing_fetch_failed = billing_fetch_failed

        if billing_fetch_failed and self._data_edge_address is None:
            if self._mnemonic is None:
                # Bundle mode (#619): fail closed unless the operator has
                # set an explicit escape-hatch override.
                env_override = _data_edge_address_env_override()
                if env_override is not None:
                    self._data_edge_address = env_override
                    self._data_edge_from_env = True
                else:
                    raise BundleDataEdgeUnresolvedError(
                        "TotalReclaw (bundle mode): the billing fetch to "
                        f"{billing_url} failed, so the authoritative "
                        "DataEdge for this environment could not be "
                        "confirmed. Refusing to fall back to the "
                        "production DataEdge default "
                        f"({_PROD_DATA_EDGE_ADDRESS_DEFAULT}) — a bundle-"
                        "mode client has no other way to know it isn't "
                        "meant to target production, and silently "
                        "proceeding here is exactly how the S1 junk-fact "
                        "class happens (facts written to the prod vault "
                        "from a staging/self-hosted host). To proceed: "
                        f"(1) make the relay at {self._relay_url} "
                        "reachable so billing can resolve the correct "
                        "DataEdge, or (2) set the "
                        "TOTALRECLAW_DATA_EDGE_ADDRESS environment "
                        "variable to the correct contract address for "
                        "this environment."
                    )
            else:
                # Mnemonic mode (#439): behavior is UNCHANGED — proceed
                # with the core's default DataEdge — but this must be
                # loud, not silent.
                logger.warning(
                    "TotalReclaw: billing fetch to %s failed — falling "
                    "back to totalreclaw_core's default DataEdge, which "
                    "is the PRODUCTION contract (%s). If this client is "
                    "meant to target staging or a self-hosted DataEdge, "
                    "writes issued now will silently land on PRODUCTION "
                    "instead.",
                    billing_url,
                    _PROD_DATA_EDGE_ADDRESS_DEFAULT,
                )

        self._chain_id_resolved = True
        return self._chain_id

    def _chain_id_fallback(self) -> int:
        """Chain id to use when the billing lookup fails or returns a
        non-200. Mnemonic-mode clients have no better source than
        DEFAULT_CHAIN_ID_FREE (their __init__-seeded value, preserved here
        rather than re-asserted, so this is a no-op for them). A
        bundle-configured client seeds ``self._chain_id`` from
        ``bundle.account.chain_id`` at construction and never had it
        overwritten before this lookup ran — this returns that value
        unchanged rather than clobbering it with the free-tier default.
        """
        return self._chain_id

    async def _ensure_chain_id(self) -> int:
        """Lazily resolve chain_id if not yet done."""
        if not self._chain_id_resolved:
            await self.resolve_chain_id()
        return self._chain_id

    @property
    def chain_id(self) -> int:
        """Return the resolved chain ID.

        Raises ``RuntimeError`` if called before the chain has been
        resolved (i.e. before any ``remember``/``forget``/``pin``/``unpin``
        call, or an explicit ``await client.resolve_chain_id()``).
        """
        if not self._chain_id_resolved:
            raise RuntimeError(
                "Chain ID not yet resolved. Call `await client.resolve_chain_id()` "
                "first, or just call `remember`/`forget`/`pin_fact`/`unpin_fact` "
                "(they resolve lazily)."
            )
        return self._chain_id

    def _get_lsh_hasher(self, dims: int = 640) -> LSHHasher:
        if self._lsh_hasher is None:
            self._lsh_hasher = LSHHasher(self._lsh_seed, dims)
        return self._lsh_hasher

    @property
    def wallet_address(self) -> str:
        """Return the CREATE2 Smart Account (SA) address.

        **Contract:** this property is only valid once the SA has been
        resolved. Resolution happens either:

        * at construction time (if ``wallet_address=`` was passed in),
        * explicitly via ``await client.resolve_address()``, or
        * implicitly on the first ``remember/recall/forget/export`` call,
          which internally calls ``_ensure_address``.

        If you read this property before any of the above has happened it
        will raise ``RuntimeError``. Historically (<=2.0.0) it silently
        returned the EOA placeholder, which led QA tooling to query the
        subgraph with the wrong address and report false negatives. See
        DIAG-PYTHON-V2-20260418.md.

        Returns
        -------
        str
            The lowercase 0x-prefixed Smart Account address.

        Raises
        ------
        RuntimeError
            If called before the address has been resolved.
        """
        if not self._address_resolved or self._wallet_address is None:
            raise RuntimeError(
                "Smart Account address not yet resolved. Call "
                "`await client.resolve_address()` before reading "
                "`wallet_address`, or simply call `remember`/`recall`/"
                "`forget`/`export` first (they resolve lazily). "
                "See DIAG-PYTHON-V2-20260418.md for background."
            )
        return self._wallet_address

    async def get_wallet_address(self) -> str:
        """Async-safe getter that resolves the SA address if needed.

        Prefer this in code that may run before any remember/recall call —
        it guarantees you get the Smart Account address without needing
        to sequence a separate ``await client.resolve_address()`` first.
        """
        await self._ensure_address()
        assert self._wallet_address is not None  # _ensure_address guarantees this
        return self._wallet_address

    @property
    def keys(self) -> DerivedKeys:
        return self._keys

    # ------------------------------------------------------------------
    # Explicit read accessors for the adapter layer (Hermes tools, the
    # agent lifecycle). These used to reach in via
    # ``getattr(client, "_eoa_address", ...)`` / ``getattr(client,
    # "_wallet_address", ...)`` etc. — brittle string probes across the
    # seam, some of which (``_sa_address``, ``smart_account_address``)
    # never existed and silently returned ``None``. Expose the real state
    # as named, non-raising properties instead.
    # ------------------------------------------------------------------
    @property
    def eoa_address(self) -> str:
        """The externally-owned account (EOA) address.

        Always available — derived from the recovery phrase at
        construction time, independent of Smart Account resolution.
        """
        return self._eoa_address

    @property
    def _eoa_private_key(self) -> bytes:
        """Deprecated alias for :attr:`_signing_priv_key`.

        cred-13 (phase2-implementation-spec.md P2-7): ``_eoa_private_key``
        became an actively misleading name once ``session-key`` signing
        exists (Phase 3) — under that mode the signing key is a fresh
        CSPRNG key, not the EOA's. Read-only alias kept for one minor
        release; internal code reads ``_signing_priv_key`` directly.
        """
        return self._signing_priv_key

    @property
    def resolved_wallet_address(self) -> Optional[str]:
        """The Smart Account address if resolved, else ``None``.

        Non-raising counterpart to :attr:`wallet_address`. Use this in
        best-effort contexts (queue keying, telemetry) that must tolerate
        an as-yet-unresolved address rather than raising.
        """
        return self._wallet_address if self._address_resolved else None

    @property
    def resolved_chain_id(self) -> Optional[int]:
        """The resolved chain id, or ``None`` if not yet resolved.

        Non-raising counterpart to :attr:`chain_id` for telemetry paths.
        """
        return self._chain_id if self._chain_id_resolved else None

    @property
    def relay(self) -> RelayClient:
        """The underlying relay client.

        Exposed so adapters can reach relay-only endpoints (e.g.
        ``create_checkout`` / ``create_topup``) without probing the
        client's private ``_relay`` attribute.
        """
        return self._relay

    @property
    def read_block(self):
        """The active client-wide read-pause episode, or ``None``.

        See :meth:`totalreclaw.relay.RelayClient.read_block` (#662) —
        surfaced here so adapters (Hermes hooks/tools) don't reach into
        ``client.relay`` for it.
        """
        return self._relay.read_block()

    @property
    def read_block_episode(self):
        """The read-pause episode id on record, or ``None``.

        Unlike :attr:`read_block`, does NOT go ``None`` when the pause's
        re-probe deadline has simply passed — only when there was never a
        block, or a success genuinely cleared one. See
        :meth:`totalreclaw.relay.RelayClient.read_block_episode`.
        """
        return self._relay.read_block_episode()

    @property
    def read_block_record(self):
        """The read-pause episode record, or ``None``. Like
        :attr:`read_block_episode` it survives the re-probe deadline; see
        :meth:`totalreclaw.relay.RelayClient.read_block_record`."""
        return self._relay.read_block_record()

    async def ensure_address(self) -> None:
        """Public, best-effort Smart Account resolution.

        Idempotent wrapper over the lazy resolver so adapters that need
        the relay to know the Smart Account (e.g. before a checkout POST)
        can trigger it without calling the private ``_ensure_address``.
        """
        await self._ensure_address()

    def _wallet_context(self, chain_id: int) -> WalletContext:
        """Assemble the :class:`WalletContext` for a store call.

        Must be called after ``_ensure_address`` — the Smart Account is
        both the ``owner`` and the ``sender`` for the write.
        """
        assert self._wallet_address is not None  # guaranteed by _ensure_address
        return WalletContext(
            keys=self._keys,
            owner=self._wallet_address,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
        )

    async def register(self) -> str:
        """Register with the relay. Returns user_id.

        Raises ``RuntimeError`` on a bundle-configured client
        (``self._mnemonic is None``) — never a silent no-op. The vault is
        registered by the provisioning origin, which holds the root and is
        the only party able to register correctly (derived-bundle-v1.md
        §4.5, normative rule); calling ``register()`` from bundle mode is a
        provisioning-origin bug, not something this client can paper over.
        The internal auto-registration check (``_ensure_registered``, used
        by remember/recall/forget/etc.) never reaches this method in bundle
        mode at all — it is a separate, silent skip, not this loud error.
        """
        if self._mnemonic is None:
            raise RuntimeError(
                "TotalReclaw.register() must not be called on a "
                "bundle-configured client — the vault is registered by the "
                "provisioning origin, which holds the root. See "
                "derived-bundle-v1.md §4.5."
            )
        auth_hash = compute_auth_key_hash(self._keys.auth_key)
        user_id = await self._relay.register(auth_hash, self._keys.salt.hex())
        self._registered = True
        return user_id

    def _release_lost_writes(self, fact_ids: list[str]) -> None:
        """``on_lost`` default (#646/#650): an accepted write was later proven
        replaced, dropped or reverted. Take its facts out of the recent-write
        ledger so the write gate lets them be stored again."""
        led = ledger_for(self)
        for fact_id in fact_ids:
            led.lost(fact_id)

    async def settle_pending_writes(
        self, *, profile: str = "background", deadline_s: Optional[float] = None
    ) -> None:
        """Resolve this account's earlier accepted writes BY HASH, apply their
        ``on_lost`` callbacks, and send nothing.

        Call it before a duplicate (write gate) decision: a ledger entry for an
        op that turned out dead must not make the gate skip a fact that was never
        stored. Cheap when nothing is pending. Raises
        :class:`~totalreclaw.userop.NothingSentError` (an earlier write is still
        unresolved after its window, or the account is busy)."""
        await self._ensure_address()
        chain_id = await self._ensure_chain_id()
        await settle_pending_writes(
            self._wallet_address,
            relay_url=self._relay.relay_url,
            auth_key_hex=self._relay.auth_key_hex or "",
            wallet_address=self._wallet_address,
            chain_id=chain_id,
            client_id=self._relay.client_id,
            session_id=self._relay.session_id,
            profile=profile,
            deadline_s=deadline_s,
            eoa_address=self._eoa_address,
            eoa_private_key=self._signing_priv_key,
            data_edge_address=self._data_edge_address,
        )

    async def resolve_maybe_op(self, maybe_op: dict) -> str:
        """Fate of a "maybe stored" op (a ``maybe_ops`` entry of a
        :class:`BatchStoreError`, or the fields of a :class:`UserOpAmbiguousError`).

        Returns ``"stored"`` (executed, success), ``"reverted"``, ``"dead"``
        (the nonce went to another op), ``"gone"`` (the bundler says
        ``rejected`` / ``failed`` twice and the nonce is unused: proof the op
        cannot land), ``"gone_unproven"`` (only ``not_found``, which a lagging
        status index also says for a live op: NOT proof, treat as pending),
        ``"pending"`` or ``"unknown"``. Read-only."""
        await self._ensure_address()
        chain_id = await self._ensure_chain_id()
        fate = await resolve_op_fate(
            self._wallet_address,
            relay_url=self._relay.relay_url,
            auth_key_hex=self._relay.auth_key_hex or "",
            wallet_address=self._wallet_address,
            hashes=list(maybe_op.get("hashes") or []),
            nonce=int(maybe_op.get("nonce") or 0),
            sent_block=int(maybe_op.get("sent_block") or 0),
            chain_id=chain_id,
            client_id=self._relay.client_id,
            session_id=self._relay.session_id,
        )
        if fate.kind == "executed":
            return "stored" if fate.success else "reverted"
        if fate.kind == "gone" and not fate.terminal:
            return "gone_unproven"
        return fate.kind

    async def remember(
        self,
        text: str,
        embedding: Optional[list[float]] = None,
        importance: float = 0.5,
        source: str = "python-client",
        fact_type: str = "claim",
        entities: Optional[list] = None,
        confidence: float = 0.85,
        # v1 taxonomy fields — part of the default write path as of 2.0.0.
        provenance: str = "user",
        scope: str = "unspecified",
        reasoning: Optional[str] = None,
        volatility: Optional[str] = None,
        extra_metadata: Optional[dict] = None,
        agent_name: Optional[str] = None,
        confirm: str = "accept",
        profile: str = "background",
        deadline_s: Optional[float] = None,
        on_lost: Optional[Callable[[list[str]], Any]] = None,
    ) -> str:
        """Store a fact. Returns the fact ID.

        Memory Taxonomy v1 is the default (and only) write path. The stored
        blob is a v1 JSON payload (``schema_version == "1.0"``) and the
        outer protobuf wrapper is tagged ``version == 4``.

        Parameters
        ----------
        text : str
            The fact text (max 512 chars after v1 normalization).
        embedding : list[float], optional
            Pre-computed embedding. When supplied, LSH trapdoors are generated.
        importance : float
            1-10 integer, or 0-1 float (auto-normalized). Defaults to 0.5 → 5.
        source : str
            The client-source tag written to the outer protobuf ``source``
            field (legacy / server-side analytics field). For v1 provenance
            (user vs assistant), use ``provenance`` below.
        fact_type : str, default "claim"
            v1 type (claim | preference | directive | commitment | episode
            | summary). Legacy v0 tokens (fact, decision, episodic, goal,
            context, rule) are coerced transparently.
        entities : list, optional
            List of entity dicts or ``ExtractedEntity`` instances.
        confidence : float, default 0.85
            LLM-self-reported confidence.
        provenance : str, default "user"
            v1 source field written into the canonical claim. Default
            ``"user"`` since the explicit tool path means the caller typed it.
        scope : str, default "unspecified"
            v1 life-domain scope.
        reasoning : str, optional
            "because Y" clause — only meaningful for decision-style claims
            (type=claim with an explicit reasoning clause).
        volatility : str, optional
            Post-extraction rescored volatility; usually left blank on
            explicit remember calls (the store path picks a default).
        agent_name : str, optional
            Issue #317 — user-given name of this agent instance ("John").
            Persisted in the encrypted blob so provenance reads "John
            (Hermes)". ``None`` (default) → resolved from
            ``TOTALRECLAW_AGENT_NAME``; unset there too → key omitted
            (behaves exactly as before).
        confirm : {"accept", "receipt", "executed"}
            ``"accept"`` (default) returns when the bundler accepts the op;
            the next write resolves it by hash first. ``"receipt"`` waits for
            this write's own fate (interactive tools, #646/#650). It still
            returns the id if the op is pending at the deadline.
            ``"executed"`` returns only once the op executed, and raises
            :class:`~totalreclaw.userop.UserOpAmbiguousError` otherwise. Use it
            before removing a fact this one replaces (#887).
        profile : {"interactive", "background"}
            Deadline profile (see ``userop.PROFILES``).
        deadline_s : float, optional
            Total budget of this call, lock wait included.
        on_lost : callable, optional
            ``on_lost(fact_ids)``: called when an accepted write is later
            proven replaced, dropped or reverted.
        """
        await self._ensure_address()
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        lsh = self._get_lsh_hasher() if embedding else None
        if on_lost is None:
            on_lost = self._release_lost_writes
        write = register_writes(ledger_for(self), [{
            "text": text, "fact_type": fact_type, "provenance": provenance,
            "extra_metadata": extra_metadata, "reasoning": reasoning, "entities": entities,
        }])[0]
        return await store_fact(
            text=text,
            wallet=self._wallet_context(chain_id),
            relay=self._relay,
            lsh_hasher=lsh,
            embedding=embedding,
            importance=importance,
            source=source,
            fact_type=fact_type,
            entities=entities,
            confidence=confidence,
            provenance=provenance,
            scope=scope,
            reasoning=reasoning,
            volatility=volatility,
            extra_metadata=extra_metadata,
            agent_name=agent_name,
            data_edge_address=self._data_edge_address,
            confirm=confirm,
            profile=profile,
            deadline_s=deadline_s,
            on_lost=on_lost,
            on_blob=ledger_for(self).record_blob,
            write_id=write["_write_id"],
        )

    async def remember_batch(
        self,
        facts: list[dict],
        source: str = "python-client",
        *,
        profile: str = "background",
        deadline_s: Optional[float] = None,
        on_lost: Optional[Callable[[list[str]], Any]] = None,
    ) -> "BatchIds":
        """Store N facts via byte-capped, adaptive batched UserOperations.

        The batch analogue of :meth:`remember`. Accepts ANY number of facts
        and internally groups them into one or more ``executeBatch`` UserOps
        (internal#448): each group respects BOTH a count ceiling
        (:data:`~totalreclaw.operations.MAX_BATCH_GROUP_COUNT`, 15) and an
        estimated calldata-byte cap
        (:data:`~totalreclaw.operations.MAX_BATCH_BYTES`, 32KB), then is stored
        with adaptive halve-on-simfail. This hoist means every caller —
        auto-extraction, recrystallize, bulk imports — inherits the same
        Pimlico executeBatch size protection that the import path was hardened
        with across 8 RCs (rc4 / internal#435).

        Behavior-preserving for the common case: a batch of <=15 light facts
        that fits under 32KB produces exactly ONE group and ONE store call,
        identical to before — byte-capping only splits OVERSIZED batches.

        Each element of ``facts`` is a dict with the same keys as
        :meth:`remember`'s parameters::

            {
                "text": str,                   # required
                "importance": float,           # default 0.5
                "embedding": list[float],      # optional
                "fact_type": str,              # default "claim"
                "entities": list,              # optional
                "confidence": float,           # default 0.85
                "provenance": str,             # default "user"
                "scope": str,                  # default "unspecified"
                "reasoning": str,              # optional
                "volatility": str,             # optional
                "agent_name": str,             # optional (#317); None→env
            }

        Parameters
        ----------
        facts : list[dict]
            One or more fact dicts (any count). An empty list raises
            ``ValueError``. Oversized batches are split internally — callers
            no longer need to pre-chunk.
        source : str, default "python-client"
            Shared ``source`` tag written to every protobuf's outer
            wrapper. Per-fact provenance (user vs assistant) still
            flows through each fact's ``provenance`` key.

        Returns
        -------
        BatchIds
            A ``list[str]`` of the pre-assigned UUID fact IDs of the STORED
            facts, in input order. Subsequent ``forget`` / ``pin_fact`` /
            ``unpin_fact`` calls work against these IDs immediately. (A group
            rejected as a duplicate contributes no ids and no error — it is
            silently skipped, matching the import path's contract.) Its
            ``batch_results`` attribute has one entry per input fact: the id,
            or ``None`` when that fact was skipped. Use it to match ids to
            facts (#751).

        Raises
        ------
        ValueError
            If ``facts`` is empty, or if any entry is missing ``text``.
        RelayWriteQuotaExceeded
            If the relay refused a group because the monthly write quota is
            used up (#747). Its ``batch_results`` lists, per input fact in
            input order, the fact id when that fact was stored before the
            refusal and ``None`` when it was not.
        BatchStoreError
            A ``RuntimeError``. Raised if one or more groups fail to store
            for a non-duplicate reason (the bundler / paymaster error is
            aggregated). AA25/AA10 are retried up to 3 times inside the
            userop layer before surfacing; a -32500 simulation-size revert
            triggers adaptive halving first. Other groups may have been
            stored: its ``batch_results`` lists, per input fact in input
            order, the fact id when that fact was stored and ``None`` when
            it was not (#753).

        Examples
        --------
        >>> fact_ids = await client.remember_batch([
        ...     {"text": "Pedro prefers dark mode",
        ...      "fact_type": "preference"},
        ...     {"text": "Pedro works at The Graph",
        ...      "fact_type": "claim"},
        ... ])
        """
        if not facts:
            raise ValueError("remember_batch requires at least one fact")
        # Before the first await: the callers screened these facts just now.
        if all(isinstance(f, dict) for f in facts):  # else refused below
            facts = register_writes(ledger_for(self), facts)
        try:
            await self._ensure_address()
            await self._ensure_registered()
            chain_id = await self._ensure_chain_id()
            # LSH is needed iff at least one fact carries an embedding. One
            # hasher is shared across every group (store_fact_batch only uses
            # it for the facts in a group that actually carry an embedding).
            needs_lsh = any(
                isinstance(f, dict) and f.get("embedding") for f in facts
            )
            lsh = self._get_lsh_hasher() if needs_lsh else None
            wallet = self._wallet_context(chain_id)
        except (RelayWriteQuotaExceeded, RelayReadBlocked):
            raise  # callers act on these types
        except Exception as e:
            if _is_shutdown_error(e):
                raise
            # No group was started: every fact is safe to send again.
            raise BatchStoreError(
                f"remember_batch: nothing was sent: {e}",
                [None] * len(facts),
                unsent=list(range(len(facts))),
            ) from e

        # #747/#751: which input facts landed, and the first write-quota refusal.
        # The adaptive helper reduces failures to strings, and a group can be
        # refused after an earlier group already stored (the relay refuses a
        # batch whole when it does not fit), so record outcomes per fact here.
        position = {id(f): i for i, f in reversed(list(enumerate(facts)))}
        stored_at: dict[int, str] = {}
        quota_refusals: list[RelayWriteQuotaExceeded] = []
        # #646/#650: groups that ended before any send, and groups whose op was
        # sent but whose fate is unknown ("maybe stored").
        unsent: list[int] = []
        maybe_ops: list[dict] = []
        not_stored: list[int] = []
        refused: list[int] = []
        if on_lost is None:
            on_lost = self._release_lost_writes

        async def _store_group(group: list[dict]) -> list[str]:
            # A group is sent again in halves: only the last attempt says what
            # is known about a fact, so an older proof does not count.
            mine = {position[id(f)] for f in group if id(f) in position}
            unsent[:] = [i for i in unsent if i not in mine]
            not_stored[:] = [i for i in not_stored if i not in mine]
            refused[:] = [i for i in refused if i not in mine]
            try:
                stored, group_ids = await store_unblocked(ledger_for(self), group, lambda g: store_fact_batch(
                    facts=g,
                    wallet=wallet,
                    relay=self._relay,
                    lsh_hasher=lsh,
                    data_edge_address=self._data_edge_address,
                    source=source,
                    profile=profile,
                    deadline_s=deadline_s,
                    on_lost=on_lost,
                    on_blob=ledger_for(self).record_blob,
                ))
            except RelayWriteQuotaExceeded as e:
                quota_refusals.append(e)
                raise
            except NothingSentError:
                unsent.extend(position[id(f)] for f in group if id(f) in position)
                raise
            except UserOpAmbiguousError as e:
                maybe_ops.append({
                    "hashes": list(e.hashes), "nonce": e.nonce,
                    "sent_block": e.sent_block, "fact_ids": list(e.fact_ids),
                    "indices": [position[id(f)] for f in group if id(f) in position],
                })
                raise
            except Exception as e:
                mine_now = [position[id(f)] for f in group if id(f) in position]
                if getattr(e, "nothing_sent", False) is True:
                    unsent.extend(mine_now)  # every build was refused
                    refused.extend(mine_now)
                elif isinstance(e, (UserOpDroppedError, UserOpRevertedError)):
                    not_stored.extend(position[id(f)] for f in group if id(f) in position)
                raise
            for fact, fact_id in zip(stored, group_ids):
                if id(fact) in position:
                    stored_at[position[id(fact)]] = fact_id
            return group_ids

        # internal#448: dual-cap group + adaptive halve-on-simfail. A floor-1
        # group that still fails surfaces here as a non-empty error list → we
        # raise so the failure is never silently dropped (duplicate rejections
        # are swallowed inside the helper).
        ids, errors = await group_and_store_adaptive(
            _store_group, facts, MAX_BATCH_GROUP_COUNT, MAX_BATCH_BYTES
        )
        results = [stored_at.get(i) for i in range(len(facts))]
        if errors and quota_refusals:
            err = quota_refusals[0]
            err.batch_results = results
            raise err
        if errors:
            raise BatchStoreError(
                f"remember_batch: {len(errors)} store group(s) failed: "
                + " | ".join(errors),
                results,
                unsent=sorted(set(unsent)),
                maybe_ops=maybe_ops,
                not_stored=sorted(set(not_stored)),
                refused=sorted(set(refused)),
            )
        return BatchIds(ids, results)

    async def recall(
        self,
        query: str,
        query_embedding: Optional[list[float]] = None,
        max_candidates: int = 250,
        top_k: int = 8,
        include_embeddings: bool = True,
    ) -> list[RerankerResult]:
        """Search for facts matching a query. Returns ranked results.

        ``include_embeddings=False`` leaves ``RerankerResult.embedding`` empty
        and skips downloading candidate vectors; with no ``query_embedding``
        the ranking is the same (see ``search_facts``).
        """
        await self._ensure_address()
        await self._ensure_registered()
        lsh = self._get_lsh_hasher() if query_embedding else None
        results = await search_facts(
            query=query,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
            query_embedding=query_embedding,
            lsh_hasher=lsh,
            max_candidates=max_candidates,
            top_k=top_k,
            include_embeddings=include_embeddings,
        )
        self._remember_recalled(results)
        return results

    def _remember_recalled(self, results: list[RerankerResult]) -> None:
        """Feed what a recall returned into the write gate's vault view, so
        the auto-extraction duplicate check sees facts the user just heard
        (an echo of a recalled fact is skipped). Best effort; entries without
        an embedding are skipped by the cache; forgotten ids are never added."""
        try:
            items = [
                {
                    "id": r.id, "text": r.text, "embedding": r.embedding,
                    "pinned": bool(r.pinned), "created_at": r.created_at,
                }
                for r in results or []
                if r.id and r.text and r.embedding
            ]
            if items:
                update_view(self, items)
        except Exception:  # noqa: BLE001 - never fail a recall over the cache
            pass

    @property
    def local_vault(self) -> LocalVault:
        """What seals this account's local state files (#945)."""
        return LocalVault(eoa=self._eoa_address, key=self._keys.encryption_key)

    @property
    def forget_ledger(self) -> ForgetLedger:
        """The encrypted, machine-local list of facts the user explicitly
        forgot (internal#605). Auto-extraction checks it before every write so
        a forgotten fact is not re-created from old conversation text."""
        # ``from_bundle`` bypasses ``__init__``, so read the cache defensively.
        ledger = getattr(self, "_forget_ledger", None)
        if ledger is None:
            ledger = ForgetLedger.for_owner(self._eoa_address, self._keys.encryption_key)
            self._forget_ledger = ledger
        # Entries an older version wrote can hold V2 subgraph ids.
        ledger.set_account(getattr(self, "_wallet_address", None))
        return ledger

    @property
    def pending_store(self) -> "PendingStoreQueue":
        """The encrypted, machine-local queue of auto-extracted facts the
        relay refused for quota (#747). They are stored once writes succeed
        again (``agent.lifecycle.drain_pending_stores``)."""
        from .agent.pending_store import PendingStoreQueue

        queue = getattr(self, "_pending_store", None)
        if queue is None:
            queue = PendingStoreQueue.for_owner(self._eoa_address, self._keys.encryption_key)
            self._pending_store = queue
        return queue

    async def payload_fact_id(self, fact_id: str) -> str:
        """The payload id of this account's fact, from the payload id or the
        V2 subgraph id. Raises ``ValueError`` for an empty id or another
        account's id. Compare, keep and write this form only."""
        await self._ensure_address()
        return _fact_ids.own_payload_id(self._wallet_address, fact_id)

    async def forget(
        self,
        fact_id: str,
        *,
        suppress_reextraction: bool = False,
        profile: str = "background",
        deadline_s: Optional[float] = None,
    ) -> ForgetResult:
        """Soft-delete a fact by writing a tombstone.

        Returns a :class:`~totalreclaw.operations.ForgetResult` — a mapping
        of ``{"success": bool, "fact_id": str}`` that mirrors the shape of
        the sibling mutations (:meth:`pin_fact`, :meth:`unpin_fact`,
        :meth:`retype`, :meth:`set_scope`). It stays backward-compatible
        with the historic ``bool`` return: ``bool(result)`` is the success
        flag, so ``if await client.forget(id): ...`` keeps working.

        ``suppress_reextraction=True`` marks a forget the USER asked for.
        The fact's text and embedding are decrypted before the tombstone and,
        once the tombstone lands, added to :attr:`forget_ledger`, so later
        auto-extraction won't store the same fact again (internal#605).
        Internal tombstones (an UPDATE replacing a fact, re-crystallization)
        leave it ``False``.

        ``fact_id`` may be the payload id or the V2 subgraph id; the result
        carries the payload id. Another account's id raises ``ValueError``
        before any write. ``partial: True`` in the result: the write landed,
        but the subgraph did not show the fact as inactive in time.
        """
        await self._ensure_address()
        fact_id = _fact_ids.own_payload_id(self._wallet_address, fact_id)
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        snapshot = None
        if suppress_reextraction:
            snapshot = await fetch_fact_plaintext(
                fact_id, self._wallet_address, self._relay, self._keys
            )
        # From here the fact may disappear, also while the vault still shows
        # it: a replacement must not reuse it (#887).
        ledger_for(self).drop_copy(fact_id)
        outcome = await forget_fact(
            fact_id,
            self._wallet_address,
            self._relay,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
            data_edge_address=self._data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
        )
        success = bool(outcome)
        if suppress_reextraction and success and not snapshot:
            # Not indexed yet (or not on the deployment that answered): this
            # process wrote it moments ago, so the write ledger has its text.
            written = {c["id"]: c for c in ledger_for(self).candidates()}.get(fact_id)
            if written:
                snapshot = {"text": written["text"], "embedding": written.get("embedding"),
                            "pinned": written["pinned"]}
        if success:
            # Store-time write gate: the subgraph keeps listing this fact until
            # it indexes the tombstone; the ledger knows it is gone.
            ledger_for(self).forget(fact_id)
            view_cache_for(self).forget(fact_id)
        if success and suppress_reextraction:
            # The local decision log can hold this memory, encrypted (#1020).
            unopened = await asyncio.to_thread(
                remove_decision_rows,
                [fact_id],
                self._wallet_address,
                snapshot["text"] if snapshot else None,
                lambda enc: decrypt(enc, self._keys.encryption_key),
            )
            if unopened:
                logger.warning("forget: %d decision log rows could not be opened and stay", unopened)
        if success and snapshot:
            try:
                # In a thread: there it can wait for another process's lock.
                await asyncio.to_thread(
                    self.forget_ledger.record,
                    fact_id, snapshot["text"], snapshot.get("embedding"),
                )
            except Exception as e:  # never fail a forget over the ledger
                logger.warning("forget ledger: record failed: %s", type(e).__name__)
        result = ForgetResult(success=success, fact_id=fact_id)
        if success and isinstance(outcome, dict) and outcome.get("partial"):
            result["partial"] = True
        # Pin state comes from the blob already decrypted for the ledger
        # snapshot (no extra network call). Absent when no snapshot was taken.
        if snapshot and "pinned" in snapshot:
            result["pinned"] = bool(snapshot["pinned"])
        return result

    async def complete_forget(
        self,
        fact_id: str,
        *,
        confirm_pinned: Optional[Callable[[str], Optional[dict]]] = None,
    ) -> dict:
        """The forget the user asks for (#934): the memory, its exact copies
        and the parts of session summaries that state it, in one batch. The
        result says what is left. See :mod:`totalreclaw.forget_op`.

        :meth:`forget` removes one row and is for internal replacements."""
        return await forget_memory(self, fact_id, confirm_pinned=confirm_pinned)

    async def pin_fact(
        self, fact_id: str, *, profile: str = "background", deadline_s: Optional[float] = None
    ) -> dict:
        """Pin a claim so auto-resolution cannot supersede it.

        Delegates to :func:`totalreclaw.operations.pin_fact` with this
        client's derived keys, wallet address, and EOA signing key.

        Returns
        -------
        dict
            ``{success, fact_id, new_fact_id, previous_status, new_status}``
            where ``fact_id`` is the original tombstoned id and
            ``new_fact_id`` is the replacement with pinned status. On
            no-op: ``{success, fact_id, previous_status, new_status, idempotent: True}``.
        """
        await self._ensure_address()
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        _drop_copy_note(self, fact_id)
        result = await pin_fact(
            fact_id=fact_id,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
            data_edge_address=self._data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            recent=ledger_for(self),
        )
        _ledger_rename(self, fact_id, result, pinned=True)
        return result

    async def unpin_fact(
        self, fact_id: str, *, profile: str = "background", deadline_s: Optional[float] = None
    ) -> dict:
        """Move a pinned claim back to ``active`` status.

        Delegates to :func:`totalreclaw.operations.unpin_fact`. Idempotent
        on claims that are already active.
        """
        await self._ensure_address()
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        _drop_copy_note(self, fact_id)
        result = await unpin_fact(
            fact_id=fact_id,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
            data_edge_address=self._data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            recent=ledger_for(self),
        )
        _ledger_rename(self, fact_id, result, pinned=False)
        return result

    async def get_fact_pin_status(self, fact_id: str) -> bool:
        """Whether ``fact_id`` is pinned (PRD-04 F1 / DEP-5).

        Delegates to :func:`totalreclaw.operations.get_fact_pin_status`.
        Raises when the state cannot be read -- callers fail closed.
        """
        await self._ensure_address()
        await self._ensure_registered()
        return await get_fact_pin_status(
            fact_id=fact_id,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
        )

    async def get_fact_source(self, fact_id: str) -> str:
        """Where the stored fact ``fact_id`` comes from (internal#928).

        Delegates to :func:`totalreclaw.operations.get_fact_source`.
        Raises when the source cannot be read -- callers fail closed.
        """
        await self._ensure_address()
        await self._ensure_registered()
        return await get_fact_source(
            fact_id=fact_id,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
        )

    async def fact_removed(self, fact_id: str) -> bool:
        """See :func:`totalreclaw.operations.fact_removed`."""
        await self._ensure_address()
        await self._ensure_registered()
        return await fact_removed(fact_id, self._wallet_address, self._relay)

    async def get_fact_state(self, fact_id: str) -> dict:
        """``{"active", "pinned"}`` of ``fact_id`` (see
        :func:`totalreclaw.operations.get_fact_state`). ``active`` is False for
        an unknown id, another account's id, an inactive fact and a tombstone.
        Raises when the state cannot be read -- callers change nothing."""
        await self._ensure_address()
        await self._ensure_registered()
        return await get_fact_state(
            fact_id=fact_id,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
        )

    async def retype(
        self, fact_id: str, new_type: str, *, profile: str = "background", deadline_s: Optional[float] = None
    ) -> dict:
        """Re-type an existing memory (claim → preference, etc.).

        Delegates to :func:`totalreclaw.retype_setscope.execute_retype`.
        Tombstones the old fact and writes a fresh v1.1 claim with the new
        ``type`` and ``superseded_by`` pointing to the old id. Preserves
        ``pin_status`` across the rewrite (issue #117 / TS PR #114).

        Returns
        -------
        dict
            ``{success, fact_id, new_fact_id, previous_type, new_type,
            previous_scope, new_scope, tx_hash, partial?}``.
        """
        await self._ensure_address()
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        _drop_copy_note(self, fact_id)
        result = await execute_retype(
            fact_id=fact_id,
            new_type=new_type,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
            data_edge_address=self._data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            recent=ledger_for(self),
        )
        _ledger_rename(self, fact_id, result, pinned=None)
        return result

    async def set_scope(
        self, fact_id: str, new_scope: str, *, profile: str = "background", deadline_s: Optional[float] = None
    ) -> dict:
        """Re-scope an existing memory (work → health, etc.).

        Delegates to :func:`totalreclaw.retype_setscope.execute_set_scope`.
        Same on-chain shape as :meth:`retype` — tombstone + new fact in
        a single atomic ``executeBatch`` UserOp.
        """
        await self._ensure_address()
        await self._ensure_registered()
        chain_id = await self._ensure_chain_id()
        _drop_copy_note(self, fact_id)
        result = await execute_set_scope(
            fact_id=fact_id,
            new_scope=new_scope,
            keys=self._keys,
            owner=self._wallet_address,
            relay=self._relay,
            eoa_private_key=self._signing_priv_key,
            eoa_address=self._eoa_address,
            sender=self._wallet_address,
            chain_id=chain_id,
            data_edge_address=self._data_edge_address,
            profile=profile,
            deadline_s=deadline_s,
            recent=ledger_for(self),
        )
        _ledger_rename(self, fact_id, result, pinned=None)
        return result

    async def export_all(self) -> list[dict]:
        """Export all active facts, decrypted."""
        await self._ensure_address()
        await self._ensure_registered()
        return await export_facts(self._keys, self._wallet_address, self._relay)

    async def fetch_recent_facts(self, limit: int = 10) -> list[dict]:
        """The ``limit`` newest active facts, decrypted, newest first.

        Returns ``[{"id", "text", "embedding", "pinned"}]``. Feeds the
        extraction dedup context (PRD-04 DEP-3).
        """
        await self._ensure_address()
        await self._ensure_registered()
        return await _fetch_recent_facts(
            self._keys, self._wallet_address, self._relay, limit=limit
        )

    async def find_duplicate_texts(self, texts: list[str]) -> list[bool]:
        """Per-text flags: True where the text's content fingerprint already
        exists as an active on-chain fact (#422 pre-write dedup).

        HMAC fingerprints only cross the wire — never plaintext. Fails open
        (all False) if the subgraph is unreachable.
        """
        if not texts:
            return []
        await self._ensure_address()
        await self._ensure_registered()
        from .crypto import generate_content_fingerprint
        fps = [
            generate_content_fingerprint(t or "", self._keys.dedup_key)
            for t in texts
        ]
        existing = await find_existing_content_fps(
            self._keys, self._wallet_address, self._relay, list(set(fps)),
        )
        return [fp in existing for fp in fps]

    async def status(self) -> BillingStatus:
        """Get billing status."""
        await self._ensure_address()
        await self._ensure_registered()
        return await self._relay.get_billing_status()

    async def close(self):
        """Close the HTTP client."""
        await self._relay.close()
