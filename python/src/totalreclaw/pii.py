"""Sensitive-data (PII / credential) screening for memory writes — PRD-04 DEP-4.

Thin adapter over ``totalreclaw_core.pii_filter`` (Rust, PyO3). The decision
logic, the category tags and the user-facing block messages all live in core,
so Hermes, the MCP server and the enclave make identical decisions.

Semantics (PRD-04 Q2, "block-and-tell"):

* automatic extraction stores a fact only when the decision is ``allow`` —
  ``block`` and ``flag`` are dropped (see :func:`drop_sensitive_facts`,
  :func:`auto_storable`);
* an explicit ``totalreclaw_remember`` stores ``allow`` and ``flag``; for
  ``block`` it returns :func:`block_notice` instead of storing, unless the
  call carries ``allow_sensitive=true`` AND a ``confirm_token`` issued by an
  earlier block, redeemed in a later conversation turn (see
  :func:`screen_explicit` and :class:`ConfirmationStore`). The tool enforces
  this, so the contract does not depend on the chat model's discretion.

Logging rule: never log the screened text — log the decision and category
only.

If the core binding is missing or raises, :func:`check` returns ``flag`` with
category ``filter_error``: automatic extraction then drops the fact (never
stores unscreened text), while an explicit remember still stores it (the
user asked for it).
"""
from __future__ import annotations

import hashlib
import hmac
import itertools
import json
import logging
import secrets
import threading
import time
import unicodedata
from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any, Iterable, Iterator, Optional, TypeVar

logger = logging.getLogger(__name__)

#: Tool parameter that overrides a ``block`` on an explicit remember.
ALLOW_SENSITIVE_PARAM = "allow_sensitive"
#: Category reported when the core filter itself is unavailable or failed.
FILTER_ERROR_CATEGORY = "filter_error"

#: Extraction actions that write a new fact (DELETE/NOOP never store text).
_STORING_ACTIONS = frozenset({"ADD", "UPDATE"})

T = TypeVar("T")


@dataclass(frozen=True)
class PiiResult:
    """Decoded ``pii_filter`` decision."""

    decision: str  # "allow" | "block" | "flag"
    category: Optional[str] = None
    message: Optional[str] = None

    @property
    def is_allow(self) -> bool:
        return self.decision == "allow"


def check(text: str) -> PiiResult:
    """Run the core filter on ``text``."""
    try:
        import totalreclaw_core

        raw = json.loads(totalreclaw_core.pii_filter(text))
        return PiiResult(
            decision=str(raw["decision"]),
            category=raw.get("category"),
            message=raw.get("message"),
        )
    except Exception as exc:  # noqa: BLE001 — fail closed for auto, open for explicit
        logger.warning(
            "pii_filter unavailable (%s); treating text as flag/%s",
            type(exc).__name__,
            FILTER_ERROR_CATEGORY,
        )
        return PiiResult(decision="flag", category=FILTER_ERROR_CATEGORY)


#: Metadata keys that hold ids and fixed codes, not memory content.
_CODE_KEYS = frozenset({"subtype", "session_id", "source_message_ids", "import_source"})


#: Above this many parts, pairs are read only of the text with each other part.
_MAX_PAIR_PARTS = 200
#: A part longer than this is read in a pair only by its two ends.
_LONG_PART = 1_000
_PART_END = 500


def _read_together(parts: list[str]) -> Iterator[str]:
    """The texts in which a value split over the parts of one memory shows
    ("PIN code" in one, the number in another): every two parts in both orders,
    and all of them. *parts* starts with the text. Joined with a space: a card
    number or an IBAN is not read over two lines."""
    if len(parts) < 2:
        return
    spaced = [" ".join(p.split()) for p in parts]  # a line break hides a split number
    ends = [p if len(p) <= _LONG_PART else f"{p[:_PART_END]} {p[-_PART_END:]}" for p in spaced]
    if len(parts) <= _MAX_PAIR_PARTS:
        pairs: Iterable[tuple[str, str]] = itertools.permutations(ends, 2)
    else:
        near = [(ends[0], p) for p in ends[1:]] + list(zip(ends[1:], ends[2:]))
        pairs = (pair for a, b in near for pair in ((a, b), (b, a)))
    yield from (f"{a} {b}" for a, b in pairs)
    yield " ".join(spaced)


def _check_part(part: str) -> PiiResult:
    """:func:`check` of one part, also in its one-line form: a number written
    over two lines shows only there."""
    result = check(part)
    if result.decision == "block":
        return result
    line = " ".join(part.split())
    if line == part:
        return result
    joined = check(line)
    return joined if joined.decision == "block" or (result.is_allow and not joined.is_allow) else result


def _blocked_fields(
    text: str, reasoning: Optional[str], others: Iterable[str],
) -> tuple[list[tuple[str, PiiResult]], Optional[PiiResult]]:
    """``(field, result)`` for each blocked field, and the first flag."""
    parts = [text] + [str(f) for f in (reasoning, *others) if f]
    results = [(field, check(field)) for field in parts]
    for field, raw in list(results):
        line = " ".join(field.split())
        if line != field:  # a number written over two lines
            result = check(line)
            if not result.is_allow and (result.decision, result.category) != (raw.decision, raw.category):
                results.append((field, result))
    alone = [(" ".join(f.split()), r.category) for f, r in results if r.decision == "block"]
    whole = " ".join(" ".join(part.split()) for part in parts)
    for joined in _read_together(parts):
        result = check(joined)
        if result.is_allow:
            continue
        # A yes holds for every value the user saw, so each reading is kept.
        # Not a pair that only repeats what a part shows alone: the other part
        # can change. All parts together count only for what nothing else shows.
        if any(c == result.category and f in joined for f, c in alone):
            continue
        if joined == whole and any(r.decision == "block" and r.category == result.category for _, r in results):
            continue
        results.append((joined, result))
    blocked = [(field, r) for field, r in results if r.decision == "block"]
    return blocked, next((r for _, r in results if not r.is_allow), None)


def _merged(blocked: list[tuple[str, PiiResult]], flagged: Optional[PiiResult]) -> PiiResult:
    if not blocked:
        return flagged or PiiResult(decision="allow")
    each = {r.category: r.message for _, r in blocked}
    return PiiResult(
        decision="block",
        category=", ".join(str(c) for c in each),
        message=" ".join(m for m in each.values() if m) or None,
    )


def check_memory(
    text: str, reasoning: Optional[str] = None, others: Iterable[str] = (),
) -> PiiResult:
    """:func:`check` over every free text that is stored with a memory. *others*:
    entity names and roles, a summary's title.
    The strictest decision wins; blocked fields of two categories name both."""
    return _merged(*_blocked_fields(text, reasoning, others))


def screen_summary(text: str, metadata: Optional[dict]) -> tuple[PiiResult, dict]:
    """Gate for an automatically written session summary.

    Returns the :func:`check_memory` result for its text and its single strings
    (title, summary text), and the metadata without the list items that are not
    ``allow``: one file name or topic does not cost the whole summary. The
    result is also a block when only the text read together with the single
    strings and the kept list items holds a value, and not ``allow`` when the
    filter cannot run on that.
    A blocked ``session_id`` is left out."""
    cleaned: dict = {}
    single: list[str] = []
    entries: list[str] = []
    removed: set[str] = set()
    for key, value in (metadata or {}).items():
        if key not in _CODE_KEYS and isinstance(value, (list, tuple)):
            results = [(item, _check_part(str(item))) for item in value]
            removed |= {str(r.category) for _, r in results if not r.is_allow}
            value = [item for item, r in results if r.is_allow]
            # Two harmless entries can hold one value: "PIN code" and "4821".
            joined = check(" ".join(" ".join(str(item).split()) for item in value))
            if len(value) > 1 and not joined.is_allow:
                removed.add(str(joined.category))
                value = []
            entries += [str(item) for item in value]
        elif key == "session_id" and value is not None and (sid := check(str(value))).decision == "block":
            removed.add(str(sid.category))
            continue
        elif key not in _CODE_KEYS and value is not None:
            single.append(str(value))
        cleaned[key] = value
    if removed:
        logger.info(
            "summary: removed sensitive part(s) (categories=%s)", ",".join(sorted(removed)),
        )
    result = check_memory(text, others=single)
    if (single or entries) and result.decision != "block":
        # All of it goes into one memory: "PIN code" and "4821". An imported
        # Crystal holds its narrative in a single field, not in the text.
        for joined in _read_together([text, *single, *entries]):
            together = check(joined)
            # Only what is clearly allowed is stored; a check that cannot run
            # is not a pass.
            if together.decision == "block" or (result.is_allow and not together.is_allow):
                result = together
            if result.decision == "block":
                break
    return result, cleaned


def auto_storable(text: str) -> bool:
    """True only when automatic extraction may store ``text``."""
    return check(text).is_allow


def parse_allow_sensitive(value: Any) -> bool:
    """Strict opt-in: only JSON ``true`` or the string ``"true"`` count.

    ``bool("false")`` is ``True`` in Python, so a naive ``bool(...)`` would
    let a stringly-typed ``"false"`` override a block.
    """
    if value is True:
        return True
    return isinstance(value, str) and value.strip().lower() == "true"


#: Confirmation tokens live this long (seconds).
CONFIRM_TOKEN_TTL_SECONDS = 30 * 60
#: At most this many live tokens are kept; the oldest is dropped first.
CONFIRM_TOKEN_MAX_LIVE = 32

CONFIRM_NEXT_STEP = (
    "Relay message to the user and show them the exact text you sent in this call. "
    "Only if they confirm in a later message, call totalreclaw_remember again with "
    "that exact text, allow_sensitive=true and this confirm_token. Never store a "
    "paraphrase or a description of the value instead, and never tell the user it "
    "was stored while stored is false."
)

def fields_next_step(fields: list[str]) -> str:
    """Added to ``next_step`` when a field besides the text was blocked."""
    return (
        f"Sensitive part: {', '.join(fields)}. Show the user what you sent there, "
        "and send it again unchanged."
    )


#: ``next_step`` for a redeem that failed on ``value_mismatch`` (internal#848).
VALUE_MISMATCH_NEXT_STEP = (
    "The confirm_token you sent belongs to different text and is still valid for "
    "that text. If the user confirmed the earlier text, call again with that exact "
    "earlier text and the earlier confirm_token. This new text needs its own "
    "confirmation: show it to the user and wait for their next message, then use "
    "the new confirm_token. Never store a paraphrase or a description of the value "
    "instead."
)

#: ``next_step`` for a redeem that failed on ``same_turn`` (internal#848).
SAME_TURN_NEXT_STEP = (
    "The user has not confirmed this yet. Relay message, show the exact text, and "
    "wait for the user's next message; do not call again in this turn. Never store "
    "a paraphrase or a description of the value instead."
)

_REJECT_NEXT_STEPS = {
    "value_mismatch": VALUE_MISMATCH_NEXT_STEP,
    "same_turn": SAME_TURN_NEXT_STEP,
}


def _normalize_value(text: str) -> str:
    """Normalize ``text`` for value binding: NFKC, casefold, collapsed whitespace."""
    return " ".join(unicodedata.normalize("NFKC", str(text)).casefold().split())


#: Cap on per-conversation turn counters kept (oldest dropped first).
_MAX_TRACKED_CONVERSATIONS = 256


#: The category of a token that only carries answers (:meth:`Answers.keep`).
_KEPT_CATEGORY = "carried"


#: Who makes this tool call, as the host says: the sender ("" when unknown) and
#: whether the chat is shared, so that a sender is needed.
_asker: ContextVar = ContextVar("totalreclaw_asker", default=("", False))


@contextmanager
def asking(sender: str, shared: bool):
    """The tool call in this block comes from *sender* (see ``_same_person``)."""
    token = _asker.set((sender, shared))
    try:
        yield
    finally:
        _asker.reset(token)


def _same_person(asked: "tuple[str, bool]") -> bool:
    """A confirmation counts only from the person that was asked. In a shared
    chat both senders must be known; in a direct chat the host may name none."""
    who, shared = _asker.get()
    asked_who, asked_shared = asked
    if shared or asked_shared:
        return bool(who) and who == asked_who
    return not who or not asked_who or who == asked_who


def asked_subject(subject: str) -> Optional[str]:
    """*subject*, for a consent token that is kept outside this store: it
    carries the sender in a shared chat, and is ``None`` when none is known."""
    who, shared = _asker.get()
    if not shared:
        return subject
    return f"{subject}\x00{who}" if who else None


#: See :func:`refuse_all_questions`.
_refuse_questions = False


def refuse_all_questions() -> None:
    """For a server that has no way to know that a user answered: from now on
    the sensitive-data, pinned-memory and forgotten-fact checks refuse instead
    of asking. No confirmation token is issued or taken. Hermes never calls
    this."""
    global _refuse_questions
    _refuse_questions = True
    for store in [confirmations, *_extra_stores]:
        store.clear()


def refuses_questions() -> bool:
    return _refuse_questions


class ConfirmationStore:
    """Process-wide store of single-use confirmation tokens for sensitive writes.

    A token is issued with a block and records the category, a keyed hash of
    the normalized text it was issued for, the conversation id (when the host
    gave one) and the turn count at issue time. :meth:`redeem` accepts it only
    if it is known, unexpired, the category and the value hash match, the
    conversation matches, it comes from the person that was asked
    (:func:`asking`), and a new turn began since issue, so the user had a
    chance to answer. A host that does not tell when a turn begins
    (:meth:`note_turn_started`) is counted by :meth:`note_turn_completed`.

    The plaintext value is never stored: only an HMAC-SHA256 under a random
    per-process salt. When a conversation id is known, the turn counter that
    must advance is that conversation's own, so another chat finishing a turn
    cannot release this chat's token. The process-wide counter is used only
    when the host gave no id for the turn. The clock is injectable for tests.
    """

    def __init__(self, clock=time.time) -> None:
        self._clock = clock
        # token -> (category, issued_at, issued_global_turn, issued_conv_turn
        #           (0: no turn known), value_hash, conversation_id, asker)
        self._tokens: "OrderedDict[str, tuple]" = OrderedDict()
        self._carried: dict = {}  # token -> (earlier answers, conversation, since, asker)
        self._turns = 0
        # conversation -> number of its last turn. One sequence for all, so a
        # conversation that was dropped here never gets an old number again.
        self._conv_turns: "OrderedDict[str, int]" = OrderedDict()
        self._conv_seq = 0
        # conversation -> its last message, for those counted at the turn start
        self._said: dict = {}
        # conversations in a turn that nobody wrote: its end does not count
        self._unwritten: set = set()
        self._salt = secrets.token_bytes(32)
        self._lock = threading.Lock()

    def _hash(self, text: Optional[str]) -> bytes:
        return hmac.new(self._salt, _normalize_value(text or "").encode("utf-8"), hashlib.sha256).digest()

    @property
    def turn_seq(self) -> int:
        with self._lock:
            return self._turns

    def note_turn_completed(self, conversation_id: Optional[str] = None) -> None:
        if _refuse_questions:
            return
        with self._lock:
            if conversation_id in self._unwritten:
                self._unwritten.discard(conversation_id)
                return
            self._turns += 1
            if conversation_id and not self._said:  # else the host tells the messages
                self._count(conversation_id)

    def note_turn_started(self, conversation_id: Optional[str], message: Any) -> None:
        """A turn began. *message* tells the user's message from the one before
        (its time); it counts once, however often this is called. ``""``: nobody
        wrote, so neither this turn nor its end counts. ``None``: the host does
        not say; the end of the turn counts then. Otherwise the end does not
        count: it can come late, when the next turn already asks."""
        if _refuse_questions:
            return
        if conversation_id and message is not None:
            with self._lock:
                new = message != "" and self._said.get(conversation_id) != message
                if new:
                    self._said[conversation_id] = message
                if message == "":
                    self._unwritten.add(conversation_id)
                else:
                    self._unwritten.discard(conversation_id)
                self._count(conversation_id, new)

    def _count(self, conversation_id: str, new: bool = True) -> None:
        self._conv_seq += new
        self._conv_turns[conversation_id] = self._conv_seq if new else self._conv_turns.get(conversation_id, 0)
        self._conv_turns.move_to_end(conversation_id)
        while len(self._conv_turns) > _MAX_TRACKED_CONVERSATIONS:
            old = self._conv_turns.popitem(last=False)[0]
            self._said.pop(old, None)
            self._unwritten.discard(old)

    def clear(self) -> None:
        """Drop every open question and carried answer."""
        with self._lock:
            self._tokens.clear()
            self._carried.clear()

    def issue(
        self,
        category: Optional[str],
        text: Optional[str] = None,
        conversation_id: Optional[str] = None,
    ) -> str:
        if _refuse_questions:
            raise RuntimeError("no confirmation can be asked here")
        with self._lock:
            token = secrets.token_hex(8)
            conv = conversation_id or None
            self._tokens[token] = (
                str(category),
                self._clock(),
                self._turns,
                self._conv_turns.get(conv, 0) if conv else 0,
                self._hash(text),
                conv,
                _asker.get(),
            )
            while len(self._tokens) > CONFIRM_TOKEN_MAX_LIVE:
                self._tokens.popitem(last=False)
            return token

    def carry(
        self,
        token: str,
        given: Iterable[bytes],
        conversation_id: Optional[str] = None,
        since: Optional[float] = None,
    ) -> None:
        """Note the answers already given (:func:`approval` keys) on *token*, the
        next question about the same write. A call has one token field. They
        count for the token lifetime from *since*, when the first was given."""
        if _refuse_questions:
            return
        with self._lock:
            self._carried = {t: v for t, v in self._carried.items() if t in self._tokens}
            if token in self._tokens and given:
                since = self._clock() if since is None else since
                self._carried[token] = (frozenset(given), conversation_id or None, since, _asker.get())

    def spend(self, given: Iterable[bytes]) -> None:
        """A write used these answers: no token brings one of them back."""
        if _refuse_questions:
            return
        used = frozenset(given)
        with self._lock:
            for token, value in list(self._carried.items()):
                if not value[0] & used:
                    continue
                del self._carried[token]
                if self._tokens.get(token, ("",))[0] == _KEPT_CATEGORY:
                    del self._tokens[token]

    def carried(
        self, token: Optional[str], conversation_id: Optional[str] = None
    ) -> tuple[frozenset, Optional[float]]:
        """The answers a live *token* carries in this conversation, and since
        when. It consumes nothing: the token's own question still has to redeem
        it."""
        if _refuse_questions:
            return frozenset(), None
        with self._lock:
            entry = self._tokens.get(token) if isinstance(token, str) else None
            value = self._carried.get(token) if entry is not None else None
            if value is None or self._clock() - value[2] >= CONFIRM_TOKEN_TTL_SECONDS:
                return frozenset(), None
            given, conv, since, asked = value
            if conv != (conversation_id or None) or not _same_person(asked):
                return frozenset(), None
            return given, since

    def redeem(
        self,
        token: Optional[str],
        category: Optional[str],
        text: Optional[str] = None,
        conversation_id: Optional[str] = None,
        now: Optional[float] = None,
        turn_seq: Optional[int] = None,
    ) -> Optional[str]:
        """Return ``None`` and consume the token if valid, else the reject reason."""
        if _refuse_questions:
            return "no_confirmations"
        if not isinstance(token, str) or not token:
            return "no_token"
        with self._lock:
            entry = self._tokens.get(token)
            if entry is None:
                return "unknown_token"
            tok_category, issued_at, issued_turn, issued_conv_turn, tok_hash, tok_conv, asked = entry
            now = self._clock() if now is None else now
            conv = conversation_id or None
            if now - issued_at >= CONFIRM_TOKEN_TTL_SECONDS:
                del self._tokens[token]
                return "expired"
            # A token issued for a conversation is redeemable only there; one
            # issued without an id is redeemable with or without one.
            if tok_conv is not None and tok_conv != conv:
                return "conversation_mismatch"
            if not _same_person(asked):
                return "other_sender"
            # The conversation's own counter when a turn of it was ever noted
            # (one that was dropped since reads 0: ask again), and always when the
            # host tells the start of its turns; otherwise the process-wide
            # counter (the host may not pass the same id to tools and to the
            # turn hooks).
            if tok_conv is not None and (issued_conv_turn or self._said or tok_conv in self._conv_turns):
                counter, issued, used = self._conv_turns.get(tok_conv, 0), issued_conv_turn, "conversation"
            else:
                counter, issued, used = self._turns, issued_turn, "global"
            if turn_seq is not None:
                counter = turn_seq
            logger.debug("confirmation turn check used the %s counter", used)
            if counter <= issued:
                return "same_turn"
            if tok_category != str(category):
                return "category_mismatch"
            if not hmac.compare_digest(tok_hash, self._hash(text)):
                return "value_mismatch"
            del self._tokens[token]
            return None


#: Shared by every conversation slot (the gateway is one process).
confirmations = ConfirmationStore()


#: Other confirmation stores that count the same turns (see ``pin_confirm``).
_extra_stores: "list[ConfirmationStore]" = []


def register_turn_store(store: ConfirmationStore) -> ConfirmationStore:
    """Have ``note_turn_completed`` also advance ``store``'s turn counters."""
    if store not in _extra_stores:
        _extra_stores.append(store)
    return store


_APPROVAL_SALT = secrets.token_bytes(32)


def approval(category: Optional[str], value: str) -> bytes:
    """What one yes covers: its question and the value the question named.
    Kept as a keyed hash, never as text."""
    message = f"{category}\x00{_normalize_value(value or '')}"
    return hmac.new(_APPROVAL_SALT, message.encode("utf-8"), hashlib.sha256).digest()


class Answers:
    """The yeses of one call (#1027). A save can need several questions (pinned,
    sensitive, forgotten) and has one token field, so each question's token
    carries the answers given before it. Each answer covers only what its own
    question named."""

    def __init__(self, token: Optional[str], conversation_id: Optional[str] = None) -> None:
        self.token = token if isinstance(token, str) else None
        self.conversation_id = conversation_id
        self.given: set = set()
        #: When the first of these answers was given.
        self.since: Optional[float] = None
        if _refuse_questions:
            return
        for store in [confirmations, *_extra_stores]:
            given, since = store.carried(self.token, conversation_id)
            self.given |= given
            if since is not None:
                self.since = since if self.since is None else min(self.since, since)

    def redeem(self, store: ConfirmationStore, category: Optional[str], value: str) -> Optional[str]:
        """``None`` when this question is answered, else the reject reason."""
        if _refuse_questions:
            return "no_confirmations"
        key = approval(category, value)
        if key in self.given:
            return None
        reason = store.redeem(self.token, category, value, self.conversation_id)
        if reason is None:
            self.given.add(key)
            if self.since is None:
                self.since = confirmations._clock()
        return reason

    def keep(self, result: dict) -> bool:
        """For a result that stored nothing and asks no question: add a token
        that carries the answers given, so the next call is not asked again."""
        if not self.given or _refuse_questions:
            return False
        result["confirm_token"] = confirmations.issue(_KEPT_CATEGORY, None, self.conversation_id)
        self.carry_to(result["confirm_token"])
        return True

    def carry_to(self, token: str) -> None:
        if _refuse_questions:
            return
        for store in [confirmations, *_extra_stores]:
            store.carry(token, self.given, self.conversation_id, self.since)

    def spend(self) -> None:
        """Call once something was stored, or may have been."""
        if _refuse_questions:
            return
        for store in [confirmations, *_extra_stores]:
            store.spend(self.given)


def note_turn_started(conversation_id: Optional[str], message: Any) -> None:
    """Record a message of the user (called before the model runs)."""
    if _refuse_questions:
        return
    for store in [confirmations, *_extra_stores]:
        store.note_turn_started(conversation_id, message)


def note_turn_completed(conversation_id: Optional[str] = None) -> None:
    """Record a completed conversation turn (called from the per-turn sync)."""
    if _refuse_questions:
        return
    confirmations.note_turn_completed(conversation_id)
    for store in _extra_stores:
        store.note_turn_completed(conversation_id)


def block_notice(
    result: PiiResult,
    confirm_token: Optional[str] = None,
    confirm_rejected: Optional[str] = None,
) -> dict:
    """Block-and-tell tool result.

    Keys and order match the planned MCP ``sensitiveBlockNotice``
    (``mcp/src/pii.ts`` does not exist yet; the MCP client must adopt this
    same shape, including ``confirm_token`` and ``next_step``, when it adds
    the filter). ``confirm_token`` and ``next_step`` are appended only when a
    token is given. ``confirm_rejected`` (the reason a redeem failed, #848) is
    appended after them only when given, and picks a reason-specific
    ``next_step``; the MCP client may adopt it later (not part of the planned
    shape yet).
    """
    notice = {
        "stored": False,
        "blocked": "sensitive",
        "category": result.category,
        "message": result.message,
        "override": ALLOW_SENSITIVE_PARAM,
    }
    if confirm_token is not None:
        notice["confirm_token"] = confirm_token
        notice["next_step"] = _REJECT_NEXT_STEPS.get(confirm_rejected or "", CONFIRM_NEXT_STEP)
        if confirm_rejected:
            notice["confirm_rejected"] = confirm_rejected
    return notice


def screen_explicit(
    text: str,
    allow_sensitive: bool,
    confirm_token: Optional[str] = None,
    conversation_id: Optional[str] = None,
    answers: Optional["Answers"] = None,
    reasoning: Optional[str] = None,
) -> tuple[PiiResult, Optional[dict]]:
    """Gate for an explicit remember, over the text and the reason stored with it.

    Returns ``(result, notice)``. ``notice`` is the block-and-tell dict to
    return instead of storing, or ``None`` when the write may proceed.
    ``allow_sensitive`` overrides a block only with a valid ``confirm_token``
    (see :class:`ConfirmationStore`); otherwise it is ignored. The token covers
    the blocked fields: a harmless one can change.
    """
    blocked, flagged = _blocked_fields(text, reasoning, ())
    result = _merged(blocked, flagged)
    if blocked:
        known = {reasoning: "reasoning", text: "text"}
        names = list(dict.fromkeys(known.get(field, "text and reasoning together") for field, _ in blocked))
        text = "\n".join(field for field, _ in blocked)

        def notice(token: Optional[str] = None, rejected: Optional[str] = None) -> dict:
            out = block_notice(result, token, rejected)
            if token is not None and any(name != "text" for name in names):
                out["next_step"] = f"{out['next_step']} {fields_next_step(names)}"
            return out

        if _refuse_questions:
            logger.info("remember refused: sensitive text (category=%s)", result.category)
            return result, {
                "stored": False,
                "blocked": "sensitive",
                "refused": "sensitive",
                "category": result.category,
                "message": (
                    f"Nothing was stored: this looks like sensitive data ({result.category}), "
                    "and this service cannot ask you to confirm it."
                ),
            }

        rejected: Optional[str] = None
        try:
            if allow_sensitive:
                if answers is None:
                    answers = Answers(confirm_token, conversation_id)
                reason = answers.redeem(confirmations, result.category, text)
                if reason is None:
                    logger.info(
                        "remember storing sensitive text on explicit request (decision=%s category=%s)",
                        result.decision,
                        result.category,
                    )
                    return result, None
                logger.info(
                    "remember blocked: allow_sensitive without a valid confirmation "
                    "(reason=%s, category=%s)",
                    reason,
                    result.category,
                )
                rejected = reason
            else:
                logger.info("remember blocked: sensitive text (category=%s)", result.category)
            return result, notice(
                confirmations.issue(result.category, text, conversation_id), rejected,
            )
        except Exception as exc:  # noqa: BLE001 — fail closed: never store, never raise
            logger.warning("remember blocked: confirmation store error (%s)", type(exc).__name__)
            try:
                return result, notice(
                    confirmations.issue(result.category, text, conversation_id), rejected,
                )
            except Exception:  # noqa: BLE001
                return result, notice()
    if not result.is_allow:
        logger.info(
            "remember storing sensitive text on explicit request (decision=%s category=%s)",
            result.decision,
            result.category,
        )
    return result, None


def drop_sensitive_facts(facts: Iterable[T]) -> list[T]:
    """Gate for automatic extraction over ``ExtractedFact``-like objects.

    ADD/UPDATE facts are kept only when their text, reason and entity names and
    roles are ``allow``; DELETE/NOOP facts pass through untouched (they write
    no text).
    """
    kept: list[T] = []
    for fact in facts:
        action = str(getattr(fact, "action", "ADD") or "ADD").upper()
        if action in _STORING_ACTIONS:
            entities = [
                e if isinstance(e, dict) else vars(e) for e in getattr(fact, "entities", None) or []
            ]
            result = check_memory(
                str(getattr(fact, "text", "") or ""),
                getattr(fact, "reasoning", None),
                [str(e[key]) for e in entities for key in ("name", "role") if e.get(key)],
            )
            if not result.is_allow:
                logger.info(
                    "auto-extraction dropped a fact (decision=%s category=%s)",
                    result.decision,
                    result.category,
                )
                continue
        kept.append(fact)
    return kept
