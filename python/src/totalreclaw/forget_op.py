"""The forget the user asks for (#934, ``docs/specs/totalreclaw/complete-forget.md``
section 4): read the whole vault once, remove what is certain in one atomic
batch, and show the rest. No LLM call.

Core decides what to remove, clean and show (``plan_forget_sweep``). Nothing
here logs memory text.
"""
from __future__ import annotations

import base64
import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Optional

from totalreclaw_core import (
    forget_next_step,
    forget_user_note,
    plan_forget_sweep,
    row_kind,
    rows_hits,
)

from . import fact_ids as _fact_ids
from .claims_helper import (
    compute_entity_trapdoors,
    is_stub_blob_hex,
    read_claim_from_blob,
)
from .crypto import (
    decrypt,
    decrypt_embedding,
    encrypt,
    encrypt_embedding,
    generate_blind_indices,
    generate_content_fingerprint,
)
from .embedding import get_embedding_dims
from .forget_guard import ForgetLedger
from .operations import _has_raw_pin_sentinel, live_decay_score
from .protobuf import (
    PROTOBUF_VERSION_V4,
    FactPayload,
    encode_fact_protobuf,
    encode_tombstone_protobuf,
)
from .relay import RelayWriteQuotaExceeded, parse_subgraph_data
from .reranker import cosine_similarity
from .subgraph_time import parse_subgraph_timestamp
from .userop import UserOpAmbiguousError, build_and_send_userop_batch
from .write_gate import ledger_for, record_write, view_cache_for
import totalreclaw_core as _core

logger = logging.getLogger(__name__)

PAGE_SIZE = 1000
#: Rows shown in ``remaining`` (``remaining_count`` has the total).
MAX_REMAINING_SHOWN = 20
#: Core ``rows_hits`` takes at most this many rows at a time.
_ROWS_HITS_CHUNK = 200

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
            embedding = decrypt_embedding(raw["encryptedEmbedding"], key)
        except Exception:
            embedding = None
    # The public date of the old row, never the one inside the blob: they can
    # differ, and the outer one stays public forever.
    seconds = parse_subgraph_timestamp(raw.get("createdAt")) or parse_subgraph_timestamp(
        raw.get("timestamp")
    )
    return _Row(blob, embedding, _iso(seconds) if seconds else "")


async def _read_vault(client: Any) -> tuple[dict[str, _Row], set[str], list[dict]]:
    """Every active row by payload id, plus the ids that could not be read.
    Any failed page raises."""
    owner = client._wallet_address.lower()
    raw: list[dict] = []
    last_id = ""
    while True:
        body = await client._relay.query_subgraph(
            _ROWS_QUERY, {"owner": owner, "lastId": last_id, "first": PAGE_SIZE}
        )
        page = parse_subgraph_data(body)["facts"]
        raw.extend(page)
        if len(page) < PAGE_SIZE:
            break
        last_id = page[-1]["id"]

    rows: dict[str, _Row] = {}
    unreadable: set[str] = set()
    for fact_id, fact in _fact_ids.by_payload_id(owner, raw).items():
        if is_stub_blob_hex(fact.get("encryptedBlob", "") or ""):
            continue
        try:
            rows[fact_id] = _decode_row(fact, client._keys.encryption_key)
        except Exception:
            unreadable.add(fact_id)
    return rows, unreadable, raw


def _cosine(a: Optional[list], b: Optional[list]) -> Optional[float]:
    if not a or not b or len(a) != len(b):
        return None
    try:
        return cosine_similarity(a, b)
    except Exception:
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
        if ledger.record(fact_id, text, embedding) is False:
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


def _nothing_removed(fact_id: str, reason: str, **extra) -> dict:
    return _result(
        fact_id, deleted=False, reason=reason,
        next_step=forget_next_step(False, False, False), **extra,
    )


def _replacement(client: Any, old_id: str, blob: str, old: _Row) -> tuple[str, str, bytes, Optional[list]]:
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
    tags = generate_blind_indices(text)
    embedding = None
    if old.embedding is not None:
        try:
            from .embedding import get_embedding

            embedding = get_embedding(text)
            tags = tags + client._get_lsh_hasher().hash(embedding)
        except Exception as e:  # word and entity tags still find the row
            logger.warning("forget: summary embedding failed (%s)", type(e).__name__)
            embedding = None
    if entities:
        tags = tags + compute_entity_trapdoors(entities)
    payload = encode_fact_protobuf(FactPayload(
        id=new_id,
        timestamp=old.timestamp,
        owner=client._wallet_address,
        encrypted_blob=base64.b64decode(encrypt(plaintext, keys.encryption_key)).hex(),
        blind_indices=tags,
        decay_score=live_decay_score(),
        source="python-client",
        content_fp=generate_content_fingerprint(text, keys.dedup_key),
        agent_id="python-client",
        encrypted_embedding=(
            encrypt_embedding(embedding, keys.encryption_key) if embedding else None
        ),
        version=PROTOBUF_VERSION_V4,
    ))
    return new_id, plaintext, payload, embedding


async def _send(client: Any, payloads: list[bytes]) -> Optional[str]:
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
            auth_key_hex=client._relay.auth_key_hex or "",
            wallet_address=client._wallet_address,
            chain_id=await client._ensure_chain_id(),
            client_id=client._relay.client_id,
            session_id=client._relay.session_id,
            data_edge_address=client._data_edge_address,
            profile="interactive",
        )
    except UserOpAmbiguousError:
        return "write_unknown"
    except RelayWriteQuotaExceeded:
        return "quota"
    except Exception as e:
        logger.warning("forget: batch of %d calls failed (%s)", len(payloads), type(e).__name__)
        # A refusal or a revert says nothing was written. Anything else, such
        # as a lost connection, leaves that open.
        certain = isinstance(e, (RuntimeError, ValueError)) or (
            type(e).__name__ == "HTTPStatusError"
        )
        return "write_failed" if certain else "write_unknown"
    return None


def _superseded_by(blob: str) -> str:
    try:
        value = json.loads(blob).get("superseded_by")
    except (ValueError, AttributeError):
        return ""
    return value if isinstance(value, str) else ""


def _written_meanwhile(
    client: Any, after: int, seen: set[str], removed: set[str], entry: Optional[dict]
) -> dict[str, _Row]:
    """Rows this process wrote since the vault was read that still hold the
    content: a copy of a removed row (pin, unpin, retype, set_scope), or a new
    write that hits."""
    fresh = {
        fact_id: _Row(blob, None, timestamp)
        for fact_id, blob, timestamp in ledger_for(client).blobs(after)
        if fact_id not in seen and fact_id not in removed
    }
    held = {i for i, row in fresh.items() if _superseded_by(row.blob) in removed}
    if entry is not None:
        others = [{"id": i, "blob": row.blob} for i, row in fresh.items() if i not in held]
        for start in range(0, len(others), _ROWS_HITS_CHUNK):
            held.update(json.loads(rows_hits(
                json.dumps(others[start:start + _ROWS_HITS_CHUNK]), json.dumps([entry])
            )))
    return {i: row for i, row in fresh.items() if i in held}


async def forget_memory(
    client: Any,
    fact_id: str,
    *,
    confirm_pinned: Optional[Callable[[str], Optional[dict]]] = None,
) -> dict:
    """Forget ``fact_id`` and everything that certainly states the same.

    ``confirm_pinned(fact_id)`` is called when the target is pinned; a result
    other than ``None`` is returned as is and nothing changes. Without it a
    pinned memory is not removed. Returns the result of spec section 4.3.
    """
    await client._ensure_address()
    fact_id = _fact_ids.own_payload_id(client._wallet_address, fact_id)
    await client._ensure_registered()
    writes = ledger_for(client)
    order = writes.blob_order()

    try:
        rows, unreadable, _ = await _read_vault(client)
    except Exception as e:
        logger.warning("forget: vault read failed (%s)", type(e).__name__)
        retry_after = getattr(e, "retry_after_s", None)
        extra = {"retry_after": int(retry_after)} if retry_after else {}
        return _nothing_removed(fact_id, "reads_unavailable", **extra)

    # What the subgraph does not list yet, and not what it still lists although
    # this process removed it.
    gone = writes.forgotten_ids()
    rows = {i: r for i, r in rows.items() if i not in gone}
    unreadable -= gone
    listed_ids = set(rows)
    for new_id, blob, timestamp in writes.blobs():
        if new_id not in rows and new_id not in gone:
            rows[new_id] = _Row(blob, None, timestamp)
    own = {item["id"]: item for item in writes.candidates()}
    for new_id, item in own.items():
        if new_id in rows and rows[new_id].embedding is None:
            rows[new_id].embedding = item.get("embedding")

    ledger = _ledger(client)
    # A target the vault does not list counts only when a confirmed write of
    # this process put it in the write ledger (as before #934): after a switch
    # of subgraph, a row that is merely not listed must not be removed.
    target = rows.get(fact_id) if fact_id in listed_ids or fact_id in own else None
    known = _ledger_entry(ledger, fact_id)
    if fact_id in unreadable:
        return _nothing_removed(fact_id, "unreadable", unreadable=len(unreadable))
    if target is None and known is None:
        if fact_id in gone:  # a summary forgotten a moment ago
            return _result(
                fact_id, deleted=True, reason=None,
                next_step=forget_next_step(False, False, False),
            )
        return {"deleted": False, "fact_id": fact_id, "error": "Memory not found"}

    pinned = bool(target) and target.pinned
    if pinned:
        notice = confirm_pinned(fact_id) if confirm_pinned else {
            "deleted": False, "fact_id": fact_id, "kept_pinned": True,
        }
        if notice is not None:
            return notice

    summary = target is not None and row_kind(target.blob) != "fact"
    added = False
    ledger_ok = True
    entry: Optional[dict] = None
    plan: dict = {
        "tombstone": [], "rewrite": [], "emptied": [], "remaining": [],
        "similar": [], "unreadable": [], "weak_target": False,
    }
    if summary:
        # A summary is not one statement: no ledger entry and no sweep.
        plan["tombstone"] = [fact_id] + [
            i for i, r in rows.items() if i != fact_id and row_kind(r.blob) == "digest"
        ]
    else:
        text = target.text if target else known["text"]
        embedding = target.embedding if target else None
        embedding = embedding or (known or {}).get("embedding")
        if not text.strip():
            return _nothing_removed(fact_id, "unreadable")
        added = known is None
        ledger_ok = _ledger_add(ledger, fact_id, text, embedding)
        entry = {"id": fact_id, "text": text}
        if embedding:
            entry["embedding"] = list(embedding)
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

    tombstones: list[str] = plan["tombstone"]
    payloads = [encode_tombstone_protobuf(i, client._wallet_address) for i in tombstones]
    replaced: dict[str, tuple] = {}
    for item in plan["rewrite"]:
        new_id, blob, payload, emb = _replacement(client, item["id"], item["blob"], rows[item["id"]])
        replaced[item["id"]] = (new_id, blob, emb, item["dropped"])
        payloads += [encode_tombstone_protobuf(item["id"], client._wallet_address), payload]

    removed = list(dict.fromkeys(tombstones + list(replaced) + [fact_id]))
    failure: Optional[str] = None
    sent = 0
    deleted = target is None
    target_alone = False
    if payloads:
        writes.start_forgetting(removed)
        try:
            failure = await _send(client, payloads)
            if failure is None:
                sent, deleted = len(payloads), True
            elif failure != "write_unknown" and fact_id in tombstones and len(payloads) > 1:
                second = await _send(client, [
                    encode_tombstone_protobuf(fact_id, client._wallet_address)
                ])
                if second is None:
                    sent, deleted, target_alone = 1, True, True
                elif second == "write_unknown":
                    failure = second
        finally:
            writes.stop_forgetting(removed)
    else:
        deleted = True

    # -- what was written ----------------------------------------------------
    if target_alone:
        done, done_rewrites, emptied = [fact_id], {}, []
    elif failure is None:
        done, done_rewrites, emptied = tombstones, replaced, plan["emptied"]
    else:
        done, done_rewrites, emptied = [], {}, []
    gone_now = list(dict.fromkeys(done + list(done_rewrites)))
    for removed_id in gone_now:
        writes.forget(removed_id)
        view_cache_for(client).forget(removed_id)
    for new_id, blob, emb, _ in done_rewrites.values():
        claim = read_claim_from_blob(blob)
        writes.record_blob(new_id, blob, _iso(int(datetime.now(timezone.utc).timestamp())))
        record_write(client, new_id, claim.get("text") or "", emb)

    if not deleted and added and failure != "write_unknown":
        ledger.release_ids([fact_id])

    remaining = [dict(r) for r in plan["remaining"]]
    listed = {r["id"] for r in remaining}
    if failure is not None:
        # What the plan would have removed or cleaned is still there.
        for other in tombstones + list(replaced):
            row = rows.get(other)
            if other == fact_id or other in gone_now or other in listed or row is None:
                continue
            kind = row_kind(row.blob)
            remaining.append({
                "id": other, "text": "" if kind == "digest" else row.text,
                "kind": kind, "pinned": row.pinned,
            })
            listed.add(other)
    if deleted:
        meanwhile = _written_meanwhile(client, order, set(rows), set(gone_now) | {fact_id}, entry)
        new_ids = {v[0] for v in done_rewrites.values()}
        for other, row in meanwhile.items():
            if other not in new_ids and other not in listed:
                remaining.append({
                    "id": other, "text": row.text, "kind": row_kind(row.blob), "pinned": row.pinned,
                })

    unread = (set(plan["unreadable"]) | unreadable) - set(gone_now)
    if failure is not None:
        reason: Optional[str] = failure
    elif unread or plan["weak_target"]:
        reason = "unreadable"
    elif remaining:
        reason = "remaining"
    elif not ledger_ok:
        reason = "ledger"
    else:
        reason = None

    rewritten = [
        {"id": old, "new_id": value[0], "dropped": value[3]} for old, value in done_rewrites.items()
    ] + [{"id": e["id"], "new_id": None, "dropped": e["dropped"]} for e in emptied]
    similar = [{"id": s["id"], "text": s["text"]} for s in plan["similar"]]
    next_step = forget_next_step(bool(remaining), bool(similar), summary)
    if rewritten:
        next_step += _DROPPED_NOTE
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
    )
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


async def _shows_removed(client: Any, fact_id: str) -> bool:
    try:
        from .confirm_indexed import confirm_indexed

        return bool(await confirm_indexed(
            fact_id, client._relay, owner=client._wallet_address, expect="inactive"
        ))
    except Exception:
        return False
