"""Judge runner: ask the client's own extraction LLM whether two facts say the same thing.

Internal plan 2026-12-01, section 4 (Python side). The pure contract (prompt,
parser, pair selection, relation -> action) lives in
:mod:`totalreclaw.same_fact_judge`; this module makes the LLM calls between
``plan_*`` and ``resolve_*``:

* :func:`judge_pairs`: one call per ``(existing, candidate)`` pair, through the
  same extraction-model fallback walk as :mod:`totalreclaw.agent.pin_check`.
* :class:`JudgeBudget`: per-cycle limits (timeout per call, cycle deadline,
  call cap), shared by the forget guard and the write gate of one extraction
  cycle.
* :func:`judge_write_decision` / :func:`judge_forget_decision`: plan, judge,
  resolve in one awaitable.

Failure rule: a pair that gets no clear answer (no config, timeout, upstream
error, unparseable reply, budget used up) has the verdict ``None`` and the
rules decide, exactly as before the judge. Nothing here logs fact text or
forgotten text.

Kill switch: ``TOTALRECLAW_SAME_FACT_JUDGE`` = ``off``, ``0``, ``false`` or
``no`` makes :func:`judge_enabled` return False; callers then use the rules.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time
from contextlib import contextmanager
from typing import Callable, Iterator, Optional, Sequence

from .. import same_fact_judge as sfj
from ..forget_guard import _cosine as cosine
from .llm_client import LLMConfig, chat_completion, complete_with_extraction_fallback
from .loop_runner import InterpreterShutdownError, is_interpreter_shutdown_error

logger = logging.getLogger(__name__)

#: Environment variable that switches the judge off (QA and incidents only).
KILL_SWITCH_ENV = "TOTALRECLAW_SAME_FACT_JUDGE"
_OFF_VALUES = frozenset({"off", "0", "false", "no"})

#: One call, including the extraction-model fallback walk.
JUDGE_CALL_TIMEOUT_S = 8.0
#: Shared deadline of one extraction cycle (forget guard and write gate).
JUDGE_CYCLE_BUDGET_S = 20.0
#: With less than this left in the cycle budget no call is started.
JUDGE_MIN_REMAINING_S = 0.5
#: Max judge calls per extraction cycle.
JUDGE_MAX_CALLS_PER_CYCLE = 8
#: Second questions about an ``UPDATE`` per cycle, not counted in the cap above.
JUDGE_MAX_UPDATE_CHECKS = 4
#: Forget questions about a part of a sentence per cycle, not counted in the cap
#: above: they must not use up the calls of the other questions.
JUDGE_MAX_PART_CALLS = 4
#: With less than this left in the cycle budget no such question is started: the
#: write gate's questions come after them.
JUDGE_PART_RESERVE_S = 8.0
#: Such a call gets no less than this, outside the reserve.
JUDGE_PART_MIN_S = 3.0
#: Max calls in flight at once.
JUDGE_MAX_PARALLEL = 4
#: Output token limit of one call.
JUDGE_MAX_TOKENS = 2000

#: Relations that block a restatement of a forgotten fact (core ``resolve_forget_judge``).
_FORGET_BLOCKING = frozenset({"SAME", "SUBSET", "SUPERSET", "NEGATION"})


def judge_enabled() -> bool:
    """False when the kill switch ``TOTALRECLAW_SAME_FACT_JUDGE`` is off."""
    return os.environ.get(KILL_SWITCH_ENV, "").strip().lower() not in _OFF_VALUES


class JudgeBudget:
    """Limits and counters of one extraction cycle.

    The deadline starts at the first reservation, not at construction, so the
    time the cycle spends before its first judge call does not count.
    """

    def __init__(
        self,
        *,
        cycle_budget_s: float = JUDGE_CYCLE_BUDGET_S,
        max_calls: int = JUDGE_MAX_CALLS_PER_CYCLE,
        call_timeout_s: float = JUDGE_CALL_TIMEOUT_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.cycle_budget_s = cycle_budget_s
        self.max_calls = max_calls
        self.call_timeout_s = call_timeout_s
        self._clock = clock
        self._started: Optional[float] = None
        self.calls = 0
        #: Pairs that got a usable verdict.
        self.judged = 0
        #: Replacements that were applied (the caller counts them, after its own
        #: checks, e.g. a pin re-check that demotes a supersede to a plain store).
        self.superseded = 0
        #: Decisions that fell back to the rules because a pair got no answer.
        self.fallback = 0
        #: Judged writes dropped because a stored fact is newer than the
        #: drained turn (#834). Shown in the summary only when non-zero.
        self.stale_skipped = 0
        #: Supersedes / UPDATE / DELETE the protected-target guard refused
        #: (internal#842). Shown in the summary only when non-zero.
        self.protected_skipped = 0
        #: Second questions asked, and those not asked because the cap or the
        #: deadline was reached (:meth:`reserve_update_check`). The second one
        #: is shown in the summary when non-zero.
        self.update_checks = 0
        self.update_unchecked = 0
        #: Replacements not made because the two facts were separate ones. Shown
        #: in the summary only when non-zero.
        self.kept_both = 0
        #: A forget question without an answer was asked again in this cycle.
        self.forget_retried = False
        #: Why :meth:`reserve` last refused a call (``calls`` or ``deadline``),
        #: and whether the one cap-hit log line of this cycle was written.
        self.cap_reason: Optional[str] = None
        self._cap_logged = False
        #: Calls :meth:`reserve` refused.
        self.refused = 0
        #: Facts with a part close to a forgotten one that were not asked about
        #: (the part limit or the time). Shown in the summary when non-zero.
        self.parts_unchecked = 0
        self._min_remaining_s = JUDGE_MIN_REMAINING_S
        self._held_back_s = 0.0

    def reserve(self) -> Optional[float]:
        """Reserve one call. Returns its timeout in seconds, or ``None`` when
        the call cap or the cycle deadline is used up."""
        if self.calls >= self.max_calls:
            self.cap_reason = "calls"
            self.refused += 1
            return None
        timeout = self._time_for_a_call()
        if timeout is None:
            self.cap_reason = "deadline"
            self.refused += 1
            return None
        self.calls += 1
        return timeout

    @contextmanager
    def part_calls(self) -> Iterator[None]:
        """Inside, :meth:`reserve` counts against the small cap of the questions
        about sentence parts. The cycle deadline stays shared, and
        :data:`JUDGE_PART_RESERVE_S` of it is left to the later questions."""
        saved = self.calls, self.max_calls, self.cap_reason, self._cap_logged
        # What the main cap has left, and never less than the small cap.
        self.calls, self.max_calls = 0, max(JUDGE_MAX_PART_CALLS, self.max_calls - self.calls)
        if self.cap_reason == "calls":
            self.cap_reason = None
        self._cap_logged = True  # the line is about the main cap
        self._held_back_s, self._min_remaining_s = JUDGE_PART_RESERVE_S, JUDGE_PART_MIN_S
        try:
            yield
        finally:
            self._held_back_s, self._min_remaining_s = 0.0, JUDGE_MIN_REMAINING_S
            self.calls, self.max_calls, self.cap_reason, self._cap_logged = saved

    def has_part_time(self) -> bool:
        """Whether a question about a sentence part could still be started.
        Does not start the cycle's clock."""
        if self._started is None:
            return True
        left = self.cycle_budget_s - (self._clock() - self._started) - JUDGE_PART_RESERVE_S
        return left >= 0

    def reserve_update_check(self) -> Optional[float]:
        """Like :meth:`reserve`, for the second question about an ``UPDATE``. It
        has its own small cap, so it takes no judge call from a later fact, and
        shares the cycle deadline."""
        timeout = self._time_for_a_call() if self.update_checks < JUDGE_MAX_UPDATE_CHECKS else None
        if timeout is None:
            self.update_unchecked += 1
        else:
            self.update_checks += 1
        return timeout

    def _time_for_a_call(self) -> Optional[float]:
        now = self._clock()
        if self._started is None:
            self._started = now
        remaining = self.cycle_budget_s - (now - self._started)
        left = remaining - self._held_back_s
        if self._held_back_s and remaining >= self._held_back_s:
            # A slow model still gets its few seconds while the reserve is whole.
            left = max(left, self._min_remaining_s)
        return None if left < self._min_remaining_s else min(self.call_timeout_s, left)

    def log_cap_hit(self) -> None:
        """Log, once per cycle, that the call cap or the cycle deadline stopped
        the judge and the rules decided the remaining pairs. Counters only,
        never fact text. The QA harness greps ``same-fact judge: cycle cap
        reached``."""
        if self.cap_reason is None or self._cap_logged:
            return
        self._cap_logged = True
        elapsed = 0.0 if self._started is None else max(0.0, self._clock() - self._started)
        logger.info(
            "same-fact judge: cycle cap reached (reason=%s calls=%d/%d elapsed=%.1fs/%.0fs "
            "judged=%d); the remaining pairs are decided by the rules",
            self.cap_reason, self.calls, self.max_calls, elapsed, self.cycle_budget_s, self.judged,
        )

    def summary(self) -> str:
        line = f"judged={self.judged} superseded={self.superseded} fallback={self.fallback}"
        if self.stale_skipped:
            line += f" stale-skipped={self.stale_skipped}"
        if self.protected_skipped:
            line += f" protected={self.protected_skipped}"
        if self.kept_both:
            line += f" kept-both={self.kept_both}"
        if self.update_unchecked:
            line += f" unchecked={self.update_unchecked}"
        if self.parts_unchecked:
            line += f" parts-unchecked={self.parts_unchecked}"
        return line


async def _judge_completion(config: LLMConfig, system_prompt: str, user_prompt: str, **kwargs):
    # temperature 0, 2000 output tokens. ``chat_completion`` sends JSON mode on
    # the providers that support it; strict schemas and reasoning effort are not
    # exposed by the shared client. Looked up at call time so tests can patch it.
    return await chat_completion(
        config, system_prompt, user_prompt,
        max_tokens=JUDGE_MAX_TOKENS, temperature=0.0, **kwargs,
    )


async def _ask(llm_config: LLMConfig, prompt: dict, timeout: float) -> Optional[str]:
    """The model's reply, or ``None``."""
    try:
        response, _used = await asyncio.wait_for(
            complete_with_extraction_fallback(
                llm_config,
                prompt["system"],
                prompt["user"],
                completion=_judge_completion,
            ),
            timeout,
        )
    except Exception as exc:  # noqa: BLE001 - every failure means "no answer"
        if is_interpreter_shutdown_error(exc):
            raise InterpreterShutdownError(str(exc)) from exc
        logger.debug("same-fact judge call failed (%s)", type(exc).__name__)
        return None
    return response


async def _judge_one(
    llm_config: LLMConfig, existing: str, candidate: str, timeout: float, gate: asyncio.Semaphore,
) -> Optional[str]:
    async with gate:
        response = await _ask(llm_config, sfj.judge_prompt(existing, candidate), timeout)
    return sfj.parse_judge_answer(response)


async def _are_separate(
    llm_config: Optional[LLMConfig], existing: str, candidate: str, budget: JudgeBudget,
) -> bool:
    """Whether an ``UPDATE`` pair is really two facts that are both true. False
    without a clear answer: the replacement then goes ahead, as before."""
    timeout = budget.reserve_update_check() if llm_config is not None else None
    if timeout is None:
        return False
    reply = await _ask(llm_config, sfj.update_check_prompt(existing, candidate), timeout)
    return sfj.parse_update_check(reply) == "SEPARATE"


async def judge_pairs(
    llm_config: Optional[LLMConfig],
    pairs: Sequence[tuple[str, str]],
    budget: JudgeBudget,
) -> list[Optional[str]]:
    """One verdict per ``(existing_text, candidate_text)`` pair, in order.

    A relation word or ``None`` (no answer). Calls run in parallel (at most
    :data:`JUDGE_MAX_PARALLEL`); a pair the budget cannot pay for gets ``None``
    without a call. Raises :class:`InterpreterShutdownError` only for
    interpreter shutdown.
    """
    verdicts: list[Optional[str]] = [None] * len(pairs)
    if llm_config is None or not pairs:
        return verdicts
    gate = asyncio.Semaphore(JUDGE_MAX_PARALLEL)
    jobs: list[tuple[int, "asyncio.Future"]] = []
    for i, (existing, candidate) in enumerate(pairs):
        timeout = budget.reserve()
        if timeout is None:
            continue
        jobs.append((i, asyncio.ensure_future(_judge_one(llm_config, existing, candidate, timeout, gate))))
    try:
        results = await asyncio.gather(*(job for _, job in jobs), return_exceptions=True)
    except BaseException:
        for _, job in jobs:
            job.cancel()
        raise
    for (i, _), res in zip(jobs, results):
        if isinstance(res, InterpreterShutdownError):
            raise res
        if isinstance(res, BaseException):
            logger.debug("same-fact judge job failed (%s)", type(res).__name__)
            continue
        verdicts[i] = res
    budget.judged += sum(1 for v in verdicts if v is not None)
    budget.log_cap_hit()
    return verdicts


async def judge_write_decision(
    llm_config: Optional[LLMConfig],
    text: str,
    embedding: Optional[Sequence[float]],
    candidates: Sequence[dict],
    budget: JudgeBudget,
    is_stale: Callable[[list[dict]], bool] = lambda pairs: False,
) -> dict:
    """Plan, judge and resolve one auto-mode write. Returns the core
    ``JudgedDecision`` dict: ``{action, match, relation, judged}`` with
    ``action`` one of ``store``, ``skip``, ``supersede``, ``replace_pending``.
    ``candidates`` may carry ``pending: True`` for earlier facts of the batch.

    The dict also carries a client-only ``pairs`` key, ``[{"fact_id",
    "verdict"}]`` (verdict ``None`` = no answer; empty when nothing was judged),
    for the staleness guard of a drained batch (#834). The core decision shape
    is unchanged.

    ``is_stale(pairs)``: the caller will skip this fact, because a stored fact is
    newer than it. No second question then: the prompt calls the new fact newer.
    """
    plan = sfj.plan_judged_write(text, embedding, candidates)
    judged_pairs: list[dict] = []
    if plan["kind"] == "decided":
        decision = plan["decision"]
    else:
        pairs = plan["pairs"]
        verdicts = await judge_pairs(llm_config, [(p["text"], text) for p in pairs], budget)
        decision = sfj.resolve_judged_write(text, plan, verdicts)
        judged_pairs = [
            {"fact_id": p["fact_id"], "verdict": v} for p, v in zip(pairs, verdicts)
        ]
        # About one UPDATE verdict in four is two separate facts, and replacing
        # would erase one of them. Ask again before a stored fact goes.
        while (
            decision["action"] in ("supersede", "replace_pending")
            and decision["relation"] == "UPDATE"
            and not is_stale(judged_pairs)
        ):
            old = decision["match"]
            if not await _are_separate(llm_config, old["text"], text, budget):
                break
            budget.kept_both += 1
            next(p for p in judged_pairs if p["fact_id"] == old["fact_id"])["verdict"] = "RELATED"
            decision = sfj.resolve_judged_write(text, plan, [p["verdict"] for p in judged_pairs])
        if not decision.get("judged"):
            budget.fallback += 1
    return {**decision, "pairs": judged_pairs}


async def judge_forget_decision(
    llm_config: Optional[LLMConfig],
    text: str,
    embedding: Optional[Sequence[float]],
    entries: Sequence[dict],
    budget: JudgeBudget,
) -> Optional[dict]:
    """Plan, judge and resolve the forget guard for one candidate fact.

    Returns ``None`` (the fact may be stored) or the blocking match ``{id,
    reason, cosine}``. A deletion note blocks with reason ``forget_request``
    and an empty id; check the reason before using the id.
    """
    plan = sfj.plan_forget_judge(text, embedding, entries)
    if plan["kind"] == "decided":
        return plan["match"]
    pairs = plan["pairs"]
    verdicts = await _forget_verdicts(llm_config, [p["text"] for p in pairs], text, budget)
    return sfj.resolve_forget_judge(plan, verdicts)


async def _forget_verdicts(
    llm_config: Optional[LLMConfig], forgotten: Sequence[str], text: str, budget: JudgeBudget
) -> list[Optional[str]]:
    """One verdict per forgotten text. A pair with no answer is asked once more
    (one such round per cycle): without a verdict only the rules are left, and
    they miss a reworded fact."""
    verdicts = await judge_pairs(llm_config, [(f, text) for f in forgotten], budget)
    open_ = [i for i, v in enumerate(verdicts) if v is None]
    if open_ and not any(v in _FORGET_BLOCKING for v in verdicts):
        # Once per cycle: with a slow model, a second wait for every fact would
        # leave the later facts no time for their first question.
        if not budget.forget_retried and budget.cap_reason is None:
            budget.forget_retried = True
            again = await judge_pairs(llm_config, [(forgotten[i], text) for i in open_], budget)
            for i, v in zip(open_, again):
                verdicts[i] = v
        if any(v is None for v in verdicts) and not any(v in _FORGET_BLOCKING for v in verdicts):
            budget.fallback += 1
    return verdicts


def close_by_parts(
    embedding: Optional[Sequence[float]],
    part_embeddings: Sequence[Sequence[float]],
    entries: Sequence[dict],
) -> list[tuple[float, dict]]:
    """The forgotten entries that only a part of a text is close to, closest
    first, as ``(cosine, entry)``. Entries the whole text is already close to
    are left out: :func:`judge_forget_decision` had them."""
    close: list[tuple[float, dict]] = []
    for e in entries:
        emb = e.get("embedding")
        if not emb or (embedding and (cosine(embedding, emb) or 0.0) >= sfj.JUDGE_FLOOR_FORGET):
            continue
        best = max((cosine(p, emb) or 0.0 for p in part_embeddings), default=0.0)
        if best >= sfj.JUDGE_FLOOR_FORGET:
            close.append((best, e))
    close.sort(key=lambda c: -c[0])
    return close[: sfj.JUDGE_MAX_PAIRS_PER_FACT]


async def judge_forget_by_parts(
    llm_config: Optional[LLMConfig],
    text: str,
    close: Sequence[tuple[float, dict]],
    budget: JudgeBudget,
) -> Optional[dict]:
    """Judge *text* against the entries of :func:`close_by_parts`: the part
    found the entry, the judge reads the whole text. Returns ``None`` or the
    blocking match ``{id, reason, cosine}``.
    """
    verdicts = await _forget_verdicts(llm_config, [e.get("text", "") for _, e in close], text, budget)
    for (best, e), v in zip(close, verdicts):
        if v in _FORGET_BLOCKING:
            return {"id": e.get("id", ""), "reason": "judge, part", "cosine": best}
    return None

