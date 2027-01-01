"""The forget the user asks for (#934, ``docs/specs/totalreclaw/complete-forget.md``
section 4): read the whole vault once, remove what is certain in one atomic
batch, and show the rest. No LLM call.

Core decides what to remove, clean and show (``plan_forget_sweep``). Nothing
here logs memory text.
"""
from __future__ import annotations

import asyncio
import math
import concurrent.futures
from array import array
import base64
import hashlib
import json
import logging
import threading
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, NamedTuple, Optional

from totalreclaw_core import (
    clean_summary,
    forget_next_step,
    forget_user_note,
    plan_forget_sweep,
    row_kind,
    rows_hits,
)

from . import blind_tags
from . import fact_ids as _fact_ids
from .claims_helper import (
    is_stub_blob_hex,
    read_claim_from_blob,
)
from .crypto import (
    decrypt,
    decrypt_embedding,
    encrypt,
    encrypt_embedding,
)
from .embedding import get_embedding_dims
from . import userop
from .forget_guard import ForgetLedger, _whole
from .operations import _has_raw_pin_sentinel, live_decay_score
from .tuning_loop import remove_decision_rows
from .protobuf import (
    PROTOBUF_VERSION_V4,
    FactPayload,
    encode_fact_protobuf_keyed,
    encode_tombstone_protobuf_keyed,
)
from .relay import (
    RelayClientTooOld,
    RelayPayloadRefused,
    RelayWriteQuotaExceeded,
    parse_subgraph_data,
)
from .reranker import cosine_similarity
from .subgraph_time import parse_subgraph_timestamp
from .userop import (
    NothingSentError,
    UserOpAmbiguousError,
    UserOpDroppedError,
    UserOpRevertedError,
    build_and_send_userop_batch,
)
from .write_gate import ledger_for, record_write, view_cache_for
import totalreclaw_core as _core

logger = logging.getLogger(__name__)

PAGE_SIZE = 1000
#: Rows shown in ``remaining`` (``remaining_count`` has the total).
MAX_REMAINING_SHOWN = 20
#: Core ``rows_hits`` takes at most this many rows at a time.
_ROWS_HITS_CHUNK = 200
#: Calls in one forget batch, the limit core plans a fact forget with.
_MAX_CALLS = 15
_LIST_FULL_NOTE = (
    " The forget list is full: tell the user that the {n} oldest forgotten memories"
    " can be saved again from a later conversation."
)

_ROWS_QUERY = """
  query ForgetRows($owner: Bytes!, $lastId: ID!, $first: Int!) {
    facts(
      where: { owner: $owner, isActive: true, id_gt: $lastId }
      first: $first
      orderBy: id
      orderDirection: asc
    ) {
      id
      encryptedBlob
      encryptedEmbedding
      timestamp
      createdAt
    }
  }
"""

_STATE_QUERY = """
  query ForgetStates($ids: [ID!]!, $owner: Bytes!) {
    facts(where: { id_in: $ids, owner: $owner }, first: 1000) {
      id
      isActive
    }
  }
"""
_STATE_CHUNK = 400  # two subgraph id forms per id

#: One forget at a time per account, across threads and event loops.
_ACCOUNT_LOCKS: dict[str, threading.Lock] = {}


def account_busy(account: str) -> bool:
    lock = _ACCOUNT_LOCKS.get(account)
    return lock is not None and lock.locked()


def drop_account(account: str) -> None:
    _ACCOUNT_LOCKS.pop(account, None)

_SUMMARY_NOTE = (
    " A session summary in `remaining` was not changed. If the user wants, forget "
    "that summary as a whole by its id."
)

#: A summary target leaves no forget-list entry, so the same id finds nothing more.
_BY_ID_NOTE = " Use each memory's own id from `remaining`, not this summary's id."

_NOT_STORED_NOTE = (
    " What is in `not_stored` was being saved at the same time and was not "
    "stored. Tell the user; if one holds something else that is still true, "
    "save that again."
)

#: Said by all clients (``tests/parity/fixtures/forget-own-notes-v1.json``).
_REMOVED_ONLY_NOTE = "A forget changes TotalReclaw only."
_OWN_NOTES_NOTE = (
    "If your own notes or memory files (for example USER.md or MEMORY.md) hold "
    "what the user asked to forget, remove only that there, and tell the user "
    "what you did or could not do, without repeating it."
)
#: An inactive id can be an old version: the content is then under a new one.
_REPLACED_NOTE = (
    "If it was replaced, search again first: forget the new id if it holds "
    "what the user asked to forget."
)

_DROPPED_NOTE = (
    " These sentences were removed from session summaries. If one holds "
    "something else that is still true, save it again."
)


class _Row:
    """One memory as read: its plaintext blob and what a rewrite needs."""

    def __init__(self, blob: str, embedding: Optional[list], timestamp: str):
        self.blob = blob
        self.embedding = embedding
        self.timestamp = timestamp  # public outer timestamp, ISO 8601

    @property
    def text(self) -> str:
        try:
            return read_claim_from_blob(self.blob).get("text") or ""
        except Exception:
            return ""

    @property
    def pinned(self) -> bool:
        try:
            if _core.is_pinned_claim(self.blob):
                return True
        except Exception:
            pass
        return _has_raw_pin_sentinel(self.blob)


def _iso(seconds: int) -> str:
    return datetime.fromtimestamp(seconds, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _open_hex(blob_hex: str, key: bytes) -> str:
    if blob_hex.startswith(("0x", "0X")):
        blob_hex = blob_hex[2:]
    return decrypt(base64.b64encode(bytes.fromhex(blob_hex)).decode("ascii"), key)


def _decode_row(raw: dict, key: bytes) -> _Row:
    """Raises when the blob cannot be decrypted."""
    blob = _open_hex(raw.get("encryptedBlob", "") or "", key)
    embedding = None
    if raw.get("encryptedEmbedding"):
        try:
            # 4 bytes a number, not a Python float each (stored ones are f16).
            embedding = array("f", decrypt_embedding(raw["encryptedEmbedding"], key))
        except Exception:
            embedding = None
    # The public date of the old row, never the one inside the blob: they can
    # differ, and the outer one stays public forever.
    seconds = parse_subgraph_timestamp(raw.get("createdAt")) or parse_subgraph_timestamp(
        raw.get("timestamp")
    )
    return _Row(blob, embedding, _iso(seconds) if seconds else "")


async def _read_vault(client: Any) -> tuple[dict[str, _Row], set[str], set[str], set[str]]:
    """Every active row by payload id, the ids that could not be read, every id
    listed, and the ids that came back with two different contents. Any failed
    page raises.

    Each page is decoded as it arrives and not kept: a large vault must fit on
    a small machine."""
    owner = client._wallet_address.lower()
    rows: dict[str, _Row] = {}
    unreadable: set[str] = set()
    conflicts: set[str] = set()
    contents: dict[str, bytes] = {}  # id -> digest of the first content seen
    bare: set[str] = set()  # ids whose row under the bare id was taken
    last_id = ""
    while True:
        body = await client._relay.query_subgraph(
            _ROWS_QUERY, {"owner": owner, "lastId": last_id, "first": PAGE_SIZE}
        )
        page = parse_subgraph_data(body)["facts"]
        if not page:  # a short page need not be the last one
            break
        for fact in page:
            raw_id = (fact or {}).get("id")
            if not raw_id:
                continue
            fact_id = _fact_ids.to_payload_id(owner, raw_id)
            blob_hex = fact.get("encryptedBlob", "") or ""
            digest = hashlib.sha256(blob_hex.encode()).digest()
            first = fact_id not in contents
            if contents.setdefault(fact_id, digest) != digest:
                conflicts.add(fact_id)
            # When both forms of one id come back, the bare row is the fact
            # (as ``fact_ids.by_payload_id``).
            if not first and (raw_id != fact_id or fact_id in bare):
                continue
            if raw_id == fact_id:
                bare.add(fact_id)
            rows.pop(fact_id, None)
            unreadable.discard(fact_id)
            if is_stub_blob_hex(blob_hex):
                continue
            try:
                rows[fact_id] = _decode_row(fact, client._keys.encryption_key)
            except Exception:
                unreadable.add(fact_id)
        if page[-1]["id"] <= last_id:  # would read the same rows for ever
            raise RuntimeError("vault read does not advance")
        last_id = page[-1]["id"]
    return rows, unreadable, set(contents), conflicts


def _cosine(a: Optional[list], b: Optional[list]) -> Optional[float]:
    if not a or not b or len(a) != len(b):
        return None
    try:
        return cosine_similarity(a, b)
    except Exception:
        return None


#: Longest a forget waits for the model to embed the memory it removes.
_EMBED_TIMEOUT_S = 30.0


class _Call(NamedTuple):
    future: concurrent.futures.Future
    started: float  # time.monotonic()


#: The last such model call, which may still run after its forget gave up.
_embed_call: Optional[_Call] = None


def _awaitable(call: concurrent.futures.Future) -> "asyncio.Future":
    running = asyncio.wrap_future(call)
    # Read a late error, or asyncio logs it with a traceback.
    running.add_done_callback(lambda f: f.cancelled() or f.exception())
    return running


#: ``await embed(text)`` of a caller with its own model workers.
Embed = Callable[[str], Awaitable[Optional[list]]]


async def _embed_forgotten(text: str, embed: Optional[Embed] = None) -> Optional[list]:
    """The vector of a text a forget writes about, or None (word rules only) when
    the model is not on this computer, fails or is too slow. Never starts the
    model download.

    With ``embed``, the caller's function is used under the same time limit and
    the one-call-at-a-time slot of this module is not."""
    global _embed_call
    try:
        if embed is not None:
            vector = await asyncio.wait_for(embed(text), _EMBED_TIMEOUT_S)
            return vector if vector and all(math.isfinite(x) for x in vector) else None
        from . import embedding
        from .agent.recall import _run_daemon

        if not embedding.model_files_cached():
            return None
        until = time.monotonic() + _EMBED_TIMEOUT_S
        if _embed_call is not None and not _embed_call.future.done():
            # One model call at a time. A young one is a slow first load; one
            # that is past the limit hangs and is not waited for again.
            left = _embed_call.started + _EMBED_TIMEOUT_S - time.monotonic()
            if left <= 0:
                return None
            await asyncio.wait([_awaitable(_embed_call.future)], timeout=left)
            if not _embed_call.future.done():
                return None
        _embed_call = _Call(_run_daemon(embedding.get_embedding, text), time.monotonic())
        # Shielded: the thread cannot be stopped and sets its result later.
        vector = await asyncio.wait_for(
            asyncio.shield(_awaitable(_embed_call.future)), max(0.0, until - time.monotonic()),
        )
        return vector if all(math.isfinite(x) for x in vector) else None
    except Exception as e:  # incl. the timeout
        logger.warning("forget: text not embedded (%s)", type(e).__name__)
        return None


def _ledger(client: Any) -> Optional[ForgetLedger]:
    ledger = getattr(client, "forget_ledger", None)
    return ledger if isinstance(ledger, ForgetLedger) else None


def _ledger_entry(ledger: Optional[ForgetLedger], fact_id: str) -> Optional[dict]:
    if ledger is None:
        return None
    return next((e for e in ledger.entries() if e.get("id") == fact_id), None)


def _ledger_add(ledger: Optional[ForgetLedger], fact_id: str, text: str, embedding) -> bool:
    """Add the target before the write. False when the ledger cannot be trusted
    to hold it."""
    if ledger is None:
        return False
    try:
        if embedding and len(embedding) != get_embedding_dims():
            embedding = None
        if ledger.record(fact_id, text, list(embedding) if embedding else None) is False:
            return False
        if getattr(ledger, "unreadable", False):
            return False
        return _ledger_entry(ledger, fact_id) is not None
    except Exception as e:
        logger.warning("forget: ledger write failed (%s)", type(e).__name__)
        return False


def _result(fact_id: str, *, deleted: bool, reason: Optional[str], next_step: str, **extra) -> dict:
    out = {
        "deleted": deleted,
        "fact_id": fact_id,
        "complete": reason is None,
        "also_removed": [],
        "rewritten": [],
        "remaining": [],
        "remaining_count": 0,
        "similar": [],
        "unreadable": 0,
        "writes_used": 0,
    }
    if reason is not None:
        out["reason"] = reason
    out.update(extra)
    out["user_note"] = forget_user_note(deleted, reason)
    out["next_step"] = next_step
    return out


async def _clean_decision_log(client: Any, fact_ids: list[str], text: Optional[str] = None) -> None:
    """Remove the decision-log rows of forgotten memories."""
    if not fact_ids:
        return
    unopened = await asyncio.to_thread(
        remove_decision_rows, fact_ids, client._wallet_address, text,
        lambda enc: decrypt(enc, client._keys.encryption_key),
        getattr(client, "_state_dir", None),
    )
    if unopened:
        logger.warning("forget: %d decision log rows could not be opened and stay", unopened)


def _nothing_removed(fact_id: str, reason: str, **extra) -> dict:
    return _result(
        fact_id, deleted=False, reason=reason,
        next_step=forget_next_step(False, False, False), **extra,
    )


async def _replacement(
    client: Any, old_id: str, blob: str, old: _Row, embed: Optional[Embed] = None
) -> tuple[str, str, bytes, Optional[list]]:
    """The new row for a cleaned summary: ``(id, blob, payload, embedding)``.
    Core kept every field; only the id, the link to the old row and what is
    derived from the text change."""
    new_id = str(uuid.uuid4())
    claim = json.loads(blob)
    claim["id"] = new_id
    claim["superseded_by"] = old_id
    plaintext = json.dumps(claim, ensure_ascii=False, separators=(",", ":"))
    keys = client._keys
    text = read_claim_from_blob(plaintext).get("text") or ""
    entities = claim.get("entities") or []
    embedding = None
    if old.embedding is not None:
        embedding = await _embed_forgotten(text, embed)
    names = blind_tags.entity_names(entities)
    try:
        tags = blind_tags.fact_tags(
            keys, text, embedding=embedding or None,
            lsh_hasher=client._get_lsh_hasher() if embedding else None,
            entity_names=names,
        )
    except Exception as e:  # word and entity tags still find the row
        logger.warning("forget: summary hashing failed (%s)", type(e).__name__)
        embedding = None
        tags = blind_tags.fact_tags(keys, text, entity_names=names)
    payload = encode_fact_protobuf_keyed(FactPayload(
        id=new_id,
        timestamp=old.timestamp,
        owner=client._wallet_address,
        encrypted_blob=base64.b64decode(encrypt(plaintext, keys.encryption_key)).hex(),
        blind_indices=tags,
        decay_score=live_decay_score(),
        source="python-client",
        content_fp=blind_tags.content_fp(keys, text),
        agent_id="python-client",
        encrypted_embedding=(
            encrypt_embedding(embedding, keys.encryption_key) if embedding else None
        ),
        version=PROTOBUF_VERSION_V4,
    ))
    return new_id, plaintext, payload, embedding


async def _send(client: Any, payloads: list[bytes], why: list) -> Optional[str]:
    """One ``executeBatch``, never split. ``None`` when it was written, else
    ``"quota"`` / ``"write_failed"`` (certainly not written) or
    ``"write_unknown"``."""
    try:
        await build_and_send_userop_batch(
            sender=client._wallet_address,
            eoa_address=client._eoa_address,
            eoa_private_key=client._signing_priv_key,
            protobuf_payloads=payloads,
            relay_url=client._relay.relay_url,
            auth=client._relay.auth,
            wallet_address=client._wallet_address,
            chain_id=await client._ensure_chain_id(),
            client_id=client._relay.client_id,
            session_id=client._relay.session_id,
            data_edge_address=client._data_edge_address,
            profile="interactive",
        )
    except UserOpAmbiguousError:
        return "write_unknown"
    except RelayWriteQuotaExceeded:  # nothing was in flight (userop.py)
        return "quota"
    except (NothingSentError, UserOpRevertedError, UserOpDroppedError) as e:
        logger.warning("forget: batch of %d calls not written (%s)", len(payloads), type(e).__name__)
        return "write_failed"
    except Exception as e:
        logger.warning("forget: batch of %d calls failed (%s)", len(payloads), type(e).__name__)
        if isinstance(e, RelayClientTooOld):
            why.append(e.user_text)
        elif isinstance(e, RelayPayloadRefused):
            why.append(f"The service refused the request: {e.why}.")
        # The writer says when it gave up before any send. Anything else
        # leaves it open.
        return "write_failed" if getattr(e, "nothing_sent", False) else "write_unknown"
    return None


def _superseded_by(blob: str) -> str:
    try:
        value = json.loads(blob).get("superseded_by")
    except (ValueError, AttributeError):
        return ""
    return value if isinstance(value, str) else ""


def _session(blob: str) -> str:
    try:
        claim = json.loads(blob)
        value = claim.get("session_id") or (claim.get("metadata") or {}).get("session_id")
    except (ValueError, AttributeError):
        return ""
    return value if isinstance(value, str) else ""


def _copies_of(rows: dict[str, _Row], fact_id: str) -> list[str]:
    """``fact_id`` and every row that replaces it, directly or through another."""
    found = [fact_id]
    for old in found:  # grows while it is walked
        found += [
            i for i, r in rows.items() if i not in found and _superseded_by(r.blob) == old
        ]
    return found


def _clean_older(plan: dict, rows: dict[str, _Row], entries: list[dict]) -> None:
    """A summary that is written again loses every forgotten fact, not only the
    one being forgotten now."""
    for item in list(plan["rewrite"]):
        row = rows[item["id"]]
        if row_kind(row.blob) != "summary":
            continue
        try:
            out = json.loads(clean_summary(item["blob"], json.dumps(entries)))
        except Exception as e:  # not written again
            logger.warning("forget: summary cleaning failed (%s)", type(e).__name__)
            plan["rewrite"].remove(item)
            plan["remaining"].append({
                "id": item["id"], "text": row.text, "kind": "summary", "pinned": row.pinned,
            })
            continue
        if out is None:
            plan["rewrite"].remove(item)
            plan["tombstone"].append(item["id"])
            plan["emptied"].append({"id": item["id"], "dropped": item["dropped"]})
        elif out.get("dropped"):
            item["blob"] = out["blob"]
            item["dropped"] += out["dropped"]


def _hits(rows: dict[str, _Row], entry: dict) -> set[str]:
    """The ids of ``rows`` that hold the forgotten content."""
    items = [{"id": i, "blob": row.blob} for i, row in rows.items()]
    found: set[str] = set()
    for start in range(0, len(items), _ROWS_HITS_CHUNK):
        found.update(json.loads(rows_hits(
            json.dumps(items[start:start + _ROWS_HITS_CHUNK]), json.dumps([entry])
        )))
    return found


def _not_plain_copies(entry: Optional[dict], rows: dict[str, _Row]) -> list[str]:
    """Texts of ``rows`` that hold more than the forgotten content: those the
    sweep would not remove as a whole."""
    if entry is None or not rows:
        return []
    try:
        plan = json.loads(plan_forget_sweep(
            json.dumps(entry), True,
            json.dumps([{"id": i, "blob": r.blob, "cosine": None} for i, r in rows.items()]),
        ))
        plain = set(plan["tombstone"])
    except Exception:
        plain = set()
    return [row.text for i, row in rows.items() if i not in plain]


def _written_meanwhile(
    client: Any, after: int, seen: set[str], removed: set[str], entry: Optional[dict]
) -> tuple[dict[str, _Row], set[str]]:
    """Rows this process wrote since the vault was read that still hold the
    content: a copy of a removed row (pin, unpin, retype, set_scope), or a new
    write that hits. One not yet sent is stopped and left out. Also returns the
    ids among them whose write is under way or of unknown fate."""
    fresh = {
        fact_id: _Row(blob, None, timestamp)
        for fact_id, blob, timestamp in ledger_for(client).blobs(after)
        if fact_id not in seen and fact_id not in removed
    }
    held = {i for i, row in fresh.items() if _superseded_by(row.blob) in removed}
    if entry is not None:
        held |= _hits({i: row for i, row in fresh.items() if i not in held}, entry)
    writes = ledger_for(client)
    pending = held & writes.pending_ids()
    sent = writes.block(pending)
    held -= pending - sent
    return {i: row for i, row in fresh.items() if i in held}, sent


async def forget_memory(
    client: Any,
    fact_id: str,
    *,
    confirm_pinned: Optional[Callable[[str], Optional[dict]]] = None,
    embed: Optional[Embed] = None,
) -> dict:
    """:func:`_forget`, one at a time per account."""
    await client._ensure_address()
    lock = _ACCOUNT_LOCKS.setdefault(client._wallet_address.lower(), threading.Lock())
    while not lock.acquire(blocking=False):
        await asyncio.sleep(0.05)
    try:
        # Marked before the first read: no rewrite may copy it from here on.
        writes = ledger_for(client)
        target = _fact_ids.own_payload_id(client._wallet_address, fact_id)
        writes.start_forgetting([target])
        try:
            return await _forget(client, fact_id, confirm_pinned=confirm_pinned, embed=embed)
        finally:
            writes.stop_forgetting([target])
    finally:
        lock.release()


async def _forget(
    client: Any,
    fact_id: str,
    *,
    confirm_pinned: Optional[Callable[[str], Optional[dict]]] = None,
    embed: Optional[Embed] = None,
) -> dict:
    """Forget ``fact_id`` and everything that certainly states the same.

    ``confirm_pinned(fact_id)`` is called when the target is pinned; a result
    other than ``None`` is returned as is and nothing changes. Without it a
    pinned memory is not removed. Returns the result of spec section 4.3.
    """
    await client._ensure_address()
    fact_id = _fact_ids.own_payload_id(client._wallet_address, fact_id)
    await client._ensure_registered()
    if getattr(client, "_fixed_data_edge", None):
        await client._ensure_chain_id()  # raises for another contract, before anything is changed
    writes = ledger_for(client)
    order = writes.blob_order()

    try:
        rows, unreadable, on_chain, conflicts = await _read_vault(client)
    except RelayClientTooOld:  # the user must hear to update
        raise
    except Exception as e:
        logger.warning("forget: vault read failed (%s)", type(e).__name__)
        retry_after = getattr(e, "retry_after_s", None)
        extra = {"retry_after": int(retry_after)} if retry_after else {}
        return _nothing_removed(fact_id, "reads_unavailable", **extra)

    # What the subgraph does not list yet, and not what it still lists although
    # this process removed it.
    gone = writes.forgotten_ids()
    # One id with two contents is listed as unreadable and not touched: a
    # removal could hit the other one.
    unreadable |= conflicts
    rows = {i: r for i, r in rows.items() if i not in gone and i not in conflicts}
    unreadable -= gone
    listed_ids = set(rows)
    # A target with a stub blob has no text and no known pin state.
    owner = client._wallet_address.lower()
    if fact_id not in gone and fact_id not in rows and fact_id in on_chain:
        unreadable.add(fact_id)
    for new_id, blob, timestamp in writes.blobs():
        if new_id not in rows and new_id not in gone and new_id not in conflicts:
            rows[new_id] = _Row(blob, None, timestamp)
    own = {item["id"]: item for item in writes.candidates()}
    for new_id, item in own.items():
        if new_id in rows and rows[new_id].embedding is None:
            rows[new_id].embedding = item.get("embedding")

    # What only this process's writes say is there: ask by id, active or not.
    recent_only = sorted(set(rows) - listed_ids)
    unchecked: set[str] = set()
    try:
        states = await _states_by_id(client, recent_only) if recent_only else {}
    except Exception as e:
        logger.warning("forget: state read failed (%s)", type(e).__name__)
        states, unchecked = {}, set(recent_only)
    for new_id, active in states.items():
        if active:
            listed_ids.add(new_id)
        else:
            rows.pop(new_id, None)
            own.pop(new_id, None)
    #: Writes not known to be stored: nothing is removed or cleaned for them.
    #: The target can be one of them: then it is stopped, or listed.
    pending = {
        i: rows.pop(i) for i in writes.pending_ids() - listed_ids if i in rows
    }

    # ``conflicts``: one of the two contents stays unseen.
    ledger = _ledger(client)
    # A target the vault does not list counts only when a confirmed write of
    # this process put it in the write ledger (as before #934): after a switch
    # of subgraph, a row that is merely not listed must not be removed.
    # So does one that was accepted and is not mined: it can be sent again.
    accepted = {
        i for rec in userop.pending_records(client._wallet_address) for i in rec.fact_ids
    } - set(pending)
    target = rows.get(fact_id) if fact_id in listed_ids or fact_id in own or fact_id in accepted else None
    saved = _ledger_entry(ledger, fact_id)
    known = saved or writes.kept_target(fact_id)
    if fact_id in unreadable:
        return _nothing_removed(fact_id, "unreadable", unreadable=len(unreadable))
    waiting_target = pending.get(fact_id)
    if waiting_target is not None and known is None:
        known = {"id": fact_id, "text": waiting_target.text}
    if target is None and known is None:
        # A memory that is no longer active can still be in the decision log. A
        # missing one is left alone: it may only not be indexed yet.
        try:
            inactive = fact_id in gone or (await _states_by_id(client, [fact_id])).get(fact_id) is False
        except Exception as e:
            logger.warning("forget: state read failed (%s)", type(e).__name__)
            inactive = False
        out = {"deleted": False, "fact_id": fact_id, "error": "Memory not found"}
        if inactive:
            await _clean_decision_log(client, [fact_id])
            out["next_step"] = (
                "Nothing was changed: this memory was already forgotten or replaced. "
                f"{_REPLACED_NOTE} {_OWN_NOTES_NOTE} Do not save a note about this request."
            )
        return out

    held = target or waiting_target
    pinned = bool(held) and held.pinned
    if pinned:
        notice = confirm_pinned(fact_id) if confirm_pinned else {
            "deleted": False, "fact_id": fact_id, "kept_pinned": True,
        }
        if notice is not None:
            return notice

    summary = held is not None and row_kind(held.blob) != "fact"
    added = False
    dropped = 0  # old entries the full forget list loses
    ledger_ok = True
    entry: Optional[dict] = None
    plan: dict = {
        "tombstone": [], "rewrite": [], "emptied": [], "remaining": [],
        "similar": [], "unreadable": [], "weak_target": False,
    }
    if summary:
        # A summary is not one statement: no ledger entry and no sweep.
        # With the copies a finished pin or retype made of it. A pinned one
        # stays, and is listed.
        for i in _copies_of(rows, fact_id):
            if i != fact_id and rows[i].pinned:
                plan["remaining"].append({
                    "id": i, "text": rows[i].text, "kind": row_kind(rows[i].blob), "pinned": True,
                })
            else:
                plan["tombstone"].append(i)
        plan["tombstone"] += [
            i for i, r in rows.items()
            if i not in plan["tombstone"] and row_kind(r.blob) == "digest"
        ]
        for i in plan["tombstone"][_MAX_CALLS:]:  # the target is first
            plan["remaining"].append({
                "id": i, "text": "" if row_kind(rows[i].blob) == "digest" else rows[i].text,
                "kind": row_kind(rows[i].blob), "pinned": rows[i].pinned,
            })
        del plan["tombstone"][_MAX_CALLS:]
    else:
        # Half an emoji is replaced: core refuses a text that holds one.
        text = _whole(held.text if held else known["text"])
        embedding = held.embedding if held else None
        embedding = embedding or (known or {}).get("embedding")
        if not text.strip():
            return _nothing_removed(fact_id, "unreadable")
        if not embedding or len(embedding) != get_embedding_dims():
            embedding = await _embed_forgotten(text, embed)
        added = saved is None
        if added and ledger is not None:
            dropped = max(len(ledger.entries()) + 1 - ledger.MAX_ENTRIES, 0)
        ledger_ok = _ledger_add(ledger, fact_id, text, embedding)
        entry = {"id": fact_id, "text": text}
        if embedding:
            entry["embedding"] = list(embedding)
        writes.keep_target(fact_id, entry)
        try:
            plan = json.loads(plan_forget_sweep(
                json.dumps(entry),
                target is not None,
                json.dumps([
                    {"id": i, "blob": r.blob, "cosine": _cosine(embedding, r.embedding)}
                    for i, r in rows.items()
                ]),
            ))
        except Exception as e:
            logger.warning("forget: planning failed (%s)", type(e).__name__)
            if added:
                ledger.release_ids([fact_id])
            return _nothing_removed(fact_id, "write_failed")

    # Stop the writes that hold the content and are not sent yet. One that was
    # sent, with no answer, may be stored: it is listed.
    sent_hits: dict[str, _Row] = {}
    stopped: list[str] = []  # texts of the writes that will now not be sent
    mixed: list[str] = []  # those of them that are not plain copies
    if pending:
        hits = {i for i, r in pending.items() if _superseded_by(r.blob) in (fact_id, *plan["tombstone"])}
        if entry is not None:
            hits |= _hits(pending, entry)
        if waiting_target is not None:
            hits.add(fact_id)
        sent_hits = {i: pending[i] for i in writes.block(hits)}
        # The target's own text is not named: the user asked to forget it.
        others = [i for i in hits if i not in sent_hits and i != fact_id]
        stopped = [pending[i].text for i in others]
        mixed = _not_plain_copies(entry, {i: pending[i] for i in others})
    # A summary whose replacement may still land: neither removed nor written
    # again, or it could end up twice, or not at all.
    may_replace = {_superseded_by(r.blob) for r in pending.values()}
    waiting = {i["id"] for i in plan["rewrite"] if i["id"] in may_replace}
    for item in [i for i in plan["rewrite"] if i["id"] in waiting]:
        plan["rewrite"].remove(item)
        row = rows[item["id"]]
        plan["remaining"].append({
            "id": item["id"], "text": row.text, "kind": row_kind(row.blob), "pinned": row.pinned,
        })
    if unchecked:  # no state for these: remove only, clean nothing
        for item in [i for i in plan["rewrite"] if i["id"] in unchecked]:
            plan["rewrite"].remove(item)
            row = rows[item["id"]]
            plan["remaining"].append({
                "id": item["id"], "text": row.text, "kind": row_kind(row.blob), "pinned": row.pinned,
            })

    # An earlier attempt may have written a summary's replacement already:
    # then only the old row goes, and no second copy is written.
    # A copy counts only when it is of the same session and stays.
    doomed = set(plan["tombstone"])
    replaced_ids = {
        old for i, r in rows.items()
        if i not in doomed and (old := _superseded_by(r.blob)) in rows
        and _session(r.blob) == _session(rows[old].blob)
    }
    for item in [i for i in plan["rewrite"] if i["id"] in replaced_ids]:
        plan["rewrite"].remove(item)
        plan["tombstone"].append(item["id"])
    if ledger is not None and plan["rewrite"]:
        _clean_older(plan, rows, ledger.entries())

    tombstones: list[str] = plan["tombstone"]
    payloads = [encode_tombstone_protobuf_keyed(i, client._wallet_address) for i in tombstones]
    replaced: dict[str, tuple] = {}
    for item in plan["rewrite"]:
        new_id, blob, payload, emb = await _replacement(client, item["id"], item["blob"], rows[item["id"]], embed)
        replaced[item["id"]] = (new_id, blob, emb, item["dropped"])
        payloads += [encode_tombstone_protobuf_keyed(item["id"], client._wallet_address), payload]

    under_way = fact_id in sent_hits  # the target itself may still be stored
    if under_way and fact_id in tombstones:
        # A removal now could be applied before the row it removes, and would
        # mark it as gone for this process.
        tombstones.remove(fact_id)
        payloads = payloads[1:]
    removed = list(dict.fromkeys(tombstones + list(replaced) + [fact_id]))
    failure: Optional[str] = None
    why: list[str] = []  # what the user can be told about a refused write
    sent = 0
    deleted = target is None and not under_way
    target_alone = False
    if payloads:
        writes.start_forgetting(removed)
        try:
            failure = await _send(client, payloads, why)
            if failure is None:
                sent = len(payloads)
                deleted = not under_way and (target is None or fact_id in tombstones)
            elif failure != "write_unknown" and fact_id in tombstones and len(payloads) > 1:
                second = await _send(client, [
                    encode_tombstone_protobuf_keyed(fact_id, client._wallet_address)
                ], why)
                if second is None:
                    sent, deleted, target_alone = 1, True, True
                elif second == "write_unknown":
                    failure = second
        except BaseException:
            # Cancelled with the batch possibly sent: keep it as unknown, so a
            # retry writes no second copy of a cleaned summary.
            writes.block(removed)
            for new_id, blob, _, _ in replaced.values():
                writes.record_blob(new_id, blob, pending=True)
                writes.claim_send([new_id])
            raise
        finally:
            writes.stop_forgetting(removed)
    else:
        deleted = not under_way

    # -- what was written ----------------------------------------------------
    if target_alone:
        done, done_rewrites, emptied = [fact_id], {}, []
    elif failure is None:
        done, done_rewrites, emptied = tombstones, replaced, plan["emptied"]
    else:
        done, done_rewrites, emptied = [], {}, []
    gone_now = list(dict.fromkeys(done + list(done_rewrites)))
    # Never sent again, however late a dropped write is retried.
    writes.block(removed if failure == "write_unknown" else gone_now)
    for removed_id in gone_now:
        writes.forget(removed_id)
        view_cache_for(client).forget(removed_id)
    rows_timestamp = {value[0]: rows[old].timestamp for old, value in done_rewrites.items()}
    for new_id, blob, emb, _ in done_rewrites.values():
        claim = read_claim_from_blob(blob)
        writes.record_blob(new_id, blob, rows_timestamp[new_id])
        record_write(client, new_id, claim.get("text") or "", emb)

    if failure == "write_unknown":  # the replacements may be stored
        for new_id, blob, _, _ in replaced.values():
            writes.record_blob(new_id, blob, pending=True)
            writes.claim_send([new_id])

    if not deleted and added and failure != "write_unknown" and not under_way:
        ledger.release_ids([fact_id])

    # By id, so that each is listed once: core can name a summary in `rewrite`
    # and also in `remaining`.
    remaining = {r["id"]: dict(r) for r in plan["remaining"]}
    for old, (new_id, blob, _, _) in done_rewrites.items():
        if remaining.pop(old, None) is not None:  # the cleaned copy still is listed
            remaining[new_id] = {
                "id": new_id, "text": read_claim_from_blob(blob).get("text") or "",
                "kind": row_kind(blob), "pinned": rows[old].pinned,
            }
    for old in done:
        if remaining.pop(old, None) is None:
            continue
        # Its replacement was written by an earlier attempt: list that one.
        for i, r in rows.items():
            if i not in gone_now and _superseded_by(r.blob) == old:
                remaining[i] = {"id": i, "text": r.text, "kind": row_kind(r.blob), "pinned": r.pinned}
    if failure is not None:
        # What the plan would have removed or cleaned is still there.
        for other in tombstones + list(replaced):
            row = rows.get(other)
            if other == fact_id or other in gone_now or other in remaining or row is None:
                continue
            kind = row_kind(row.blob)
            remaining[other] = {
                "id": other, "text": "" if kind == "digest" else row.text,
                "kind": kind, "pinned": row.pinned,
            }
    for other, row in sent_hits.items():
        remaining.setdefault(other, {
            "id": other, "text": row.text, "kind": row_kind(row.blob), "pinned": row.pinned,
        })
    unconfirmed = set(sent_hits) | waiting
    if deleted:
        meanwhile, still_open = _written_meanwhile(
            client, order, set(rows) | set(pending), set(gone_now) | {fact_id}, entry
        )
        unconfirmed |= still_open
        new_ids = {v[0] for v in done_rewrites.values()}
        for other, row in meanwhile.items():
            if other not in new_ids:
                remaining.setdefault(other, {
                    "id": other, "text": row.text, "kind": row_kind(row.blob), "pinned": row.pinned,
                })

    # The local decision log can hold this memory, encrypted (#1020). The
    # target counts while the forget list holds it, also when the write is open.
    listed = deleted or (entry is not None and _ledger_entry(ledger, fact_id) is not None)
    await _clean_decision_log(
        client, ([fact_id] if listed else []) + gone_now, entry["text"] if listed and entry else None,
    )

    unread = (set(plan["unreadable"]) | unreadable) - set(gone_now)
    if failure is not None:
        reason: Optional[str] = failure
    elif unconfirmed:
        reason = "write_unknown"
    elif unread or unchecked or conflicts or plan["weak_target"]:
        reason = "unreadable"
    elif remaining:
        reason = "remaining"
    elif not ledger_ok or (ledger is not None and ledger.unreadable):
        reason = "ledger"
    else:
        reason = None

    rewritten = [
        {"id": old, "new_id": value[0], "dropped": value[3]} for old, value in done_rewrites.items()
    ] + [{"id": e["id"], "new_id": None, "dropped": e["dropped"]} for e in emptied]
    similar = [{"id": s["id"], "text": s["text"]} for s in plan["similar"]]
    remaining = list(remaining.values())
    next_step = forget_next_step(bool(remaining), bool(similar), summary)
    if rewritten:
        next_step += _DROPPED_NOTE
    if any(r["kind"] == "summary" for r in remaining):
        next_step += _SUMMARY_NOTE
    if summary and remaining:
        next_step += _BY_ID_NOTE
    # What was stopped stays unsent. After a forget that worked, a plain copy
    # is no loss; a memory that holds more than the content is.
    lost = stopped if failure is not None else mixed
    if lost:
        next_step += _NOT_STORED_NOTE
    if dropped:
        next_step += _LIST_FULL_NOTE.format(n=dropped)
    if deleted:
        next_step += f" {_REMOVED_ONLY_NOTE} {_OWN_NOTES_NOTE}"
    emptied_ids = {e["id"] for e in emptied}
    out = _result(
        fact_id, deleted=deleted, reason=reason, next_step=next_step,
        also_removed=[i for i in done if i != fact_id and i not in emptied_ids],
        rewritten=rewritten,
        remaining=remaining[:MAX_REMAINING_SHOWN],
        remaining_count=len(remaining),
        similar=similar,
        unreadable=len(unread),
        writes_used=sent,
        **({"not_stored": lost[:MAX_REMAINING_SHOWN]} if lost else {}),
    )
    if why:  # too old, or a payload the service cannot take
        out["user_note"] = f"{out['user_note']} {why[0]}"
    if deleted and fact_id in done:
        if pinned:
            out["was_pinned"] = True
        if not await _shows_removed(client, fact_id):
            out["partial"] = True  # written, not visible in reads yet
    logger.info(
        "forget: deleted=%s reason=%s calls=%d removed=%d rewritten=%d remaining=%d unreadable=%d",
        deleted, reason or "-", sent, len(out["also_removed"]), len(rewritten),
        len(remaining), len(unread),
    )
    return out


async def _states_by_id(client: Any, ids: list[str]) -> dict[str, bool]:
    """``id -> still active`` for the ids the subgraph has a row for, active or
    not. Any failed read raises."""
    owner = client._wallet_address.lower()
    out: dict[str, bool] = {}
    for start in range(0, len(ids), _STATE_CHUNK):
        wanted = [
            form for i in ids[start:start + _STATE_CHUNK]
            for form in _fact_ids.lookup_ids(owner, i)
        ]
        body = await client._relay.query_subgraph(_STATE_QUERY, {"ids": wanted, "owner": owner})
        found = _fact_ids.by_payload_id(owner, parse_subgraph_data(body)["facts"])
        out.update({i: row.get("isActive") is not False for i, row in found.items()})
    return out


async def _shows_removed(client: Any, fact_id: str) -> bool:
    try:
        from .confirm_indexed import confirm_indexed

        return bool(await confirm_indexed(
            fact_id, client._relay, owner=client._wallet_address, expect="inactive"
        ))
    except Exception:
        return False
