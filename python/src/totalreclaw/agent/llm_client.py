"""
LLM client for TotalReclaw fact extraction.

Auto-detects the user's LLM provider from environment variables
AND — since 2.2.2 — from ``~/.hermes/config.yaml`` + ``~/.hermes/.env``
so Hermes plugin users don't have to duplicate their model choice as
an ``OPENAI_MODEL`` env var (Bug #4, QA 2026-04-20).

Supports OpenAI-compatible APIs and Anthropic Messages API. Uses a
cheap/fast model for extraction to minimize cost.

This module is framework-agnostic and can be used by any Python agent
integration (Hermes, LangChain, CrewAI, or custom agents).
"""
from __future__ import annotations

import asyncio as _asyncio
import importlib
import inspect
import json
import logging
import math
import os
import re
import threading
import sys as _sys
import time as _time
from dataclasses import dataclass, replace as _dc_replace
from datetime import datetime
from pathlib import Path
from typing import Any, NamedTuple, Optional
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)


#: Per-provider canonical model-name env var candidates. Checked in order;
#: first hit wins. ``HERMES_MODEL`` is Hermes 0.10.0's session-level setting
#: that always reflects the active model regardless of provider. Generic
#: fallbacks (``OPENAI_MODEL`` / ``ANTHROPIC_MODEL`` / ``LLM_MODEL``) keep
#: pre-0.10.0 installs working.
_PROVIDER_MODEL_ENV_VARS = {
    "zai": ["HERMES_MODEL", "ZAI_MODEL", "GLM_MODEL"],
    "openai": ["HERMES_MODEL", "OPENAI_MODEL"],
    "anthropic": ["HERMES_MODEL", "ANTHROPIC_MODEL"],
    "openrouter": ["HERMES_MODEL", "OPENROUTER_MODEL"],
    "groq": ["HERMES_MODEL", "GROQ_MODEL"],
    "deepseek": ["HERMES_MODEL", "DEEPSEEK_MODEL"],
    "mistral": ["HERMES_MODEL", "MISTRAL_MODEL"],
    "gemini": ["HERMES_MODEL", "GEMINI_MODEL", "GOOGLE_MODEL"],
    "xai": ["HERMES_MODEL", "XAI_MODEL"],
    "together": ["HERMES_MODEL", "TOGETHER_MODEL"],
}


@dataclass
class LLMConfig:
    api_key: str
    base_url: str
    model: str
    api_format: str  # "openai", "anthropic" or "hermes"
    #: True when the endpoint came from the user's own configuration
    #: (``ZAI_BASE_URL`` / ``GLM_BASE_URL``, Hermes ``config.yaml`` or
    #: ``auth.json``) rather than our default. :func:`chat_completion` never
    #: flips a pinned z.ai endpoint: a Coding-plan user's calls stay on the
    #: Coding endpoint, even when it answers 1113 (its rate-limit code).
    endpoint_pinned: bool = False
    #: With ``api_format="hermes"``: the provider that Hermes calls for us.
    #: ``api_key`` and ``base_url`` are then empty; Hermes has both.
    hermes_provider: str = ""
    #: The Hermes home that config was read from; checked again at the call.
    hermes_home: str = ""


# zai exposes TWO public endpoints:
#   - CODING: backs GLM Coding Plan subscriptions (default here).
#   - STANDARD: backs PAYG balances.
# A coding-plan key hitting STANDARD (or vice-versa) returns HTTP 429 with
# body "Insufficient balance or no resource package. Please recharge." —
# misleading because the subscription is in good standing. The rc.3
# auto-fallback in :func:`chat_completion` flips between these two when it
# detects that error signature.
ZAI_CODING_BASE_URL = "https://api.z.ai/api/coding/paas/v4"
ZAI_STANDARD_BASE_URL = "https://api.z.ai/api/paas/v4"


# ---------------------------------------------------------------------------
# rc.24 F2 — same-provider cheap-model selection for auto-extraction.
#
# Pedro's design directive (2026-04-26):
#   - Reuse the SAME provider, endpoint, and API key that's already
#     powering the agent's main chat. NEVER introduce a second provider
#     just for extraction (no Anthropic-Haiku-as-fallback shape). NEVER
#     re-route the endpoint based on model name (the user's API key is
#     scoped to ONE endpoint; flipping would 401).
#   - WITHIN that provider+endpoint, pick a cheaper / faster MODEL.
#   - Mirror the OpenClaw rc.22 plugin's auth-profiles UX:
#     ``CHEAP_MODEL_BY_PROVIDER`` table + word-boundary cheap-indicator
#     pattern (so chat model names like ``gemini-2.5-pro`` aren't
#     mis-detected as "already cheap" because they contain ``mini``).
#
# Reference impl (canonical, byte-aligned where possible):
#   ``skill/plugin/llm-client.ts::CHEAP_MODEL_BY_PROVIDER`` +
#   ``deriveCheapModel`` + ``CHEAP_INDICATORS`` / ``CHEAP_INDICATOR_RE``.
#   Pedro's directive 2026-04-26: "OpenClaw rc.22 already SOLVED this
#   exact problem; mirror that pattern instead of inventing".
#
# This replaces the rc.23 status-quo of "extraction uses the user's
# chat model verbatim" which (a) charged GPT-4 prices for what the
# extraction prompt only needs at ~7B-class quality, and (b) hit the
# F2 silent-empty-content bug when GLM-5.1-on-Coding was the chat
# model (GLM-5.1 isn't supported on the Coding endpoint; the API
# returns HTTP 200 with empty body).
#
# 2.5.3rc4: each provider has an ORDERED candidate list (endpoint-aware
# for z.ai) instead of one model, and a candidate that proves unusable at
# runtime is skipped in favour of the next one, ending at the chat model.
# Users never have to pick a model.
#
# Overrides (see :func:`extraction_model_plan`)
#   ``TOTALRECLAW_EXTRACTION_MODEL`` env var (operator), then the user's
#   ``extraction_model`` setting in ``~/.totalreclaw/settings.json``, which
#   the agent sets via the ``totalreclaw_set_extraction_model`` tool when
#   the user asks for a specific model. No restart needed for the setting.
# ---------------------------------------------------------------------------


#: Cheap-tier indicator tokens. Matched at hyphen / underscore / dot
#: boundaries (see :data:`_CHEAP_INDICATOR_RE`) so chat model names
#: like ``gemini-2.5-pro`` aren't mis-detected as "cheap" because they
#: contain ``mini``. Mirrors ``skill/plugin/llm-client.ts::CHEAP_INDICATORS``
#: for parity with the OpenClaw plugin.
_CHEAP_INDICATORS: tuple[str, ...] = (
    "flash", "mini", "nano", "haiku", "small", "lite", "fast",
)


_CHEAP_INDICATOR_RE = re.compile(
    r"(?:^|[-_/.])(?:" + "|".join(_CHEAP_INDICATORS) + r")(?:[-_/.]|$)",
    re.IGNORECASE,
)


#: Ordered extraction-model candidates per provider (lower-case name).
#: The first entry is the default; later entries are tried, in order, only
#: when an earlier one turns out to be unusable for this user (see
#: :func:`complete_with_extraction_fallback`). The user's chat model is
#: always appended as the final fallback, so these lists only hold models
#: we know exist on the provider's default endpoint today.
#:
#: Must match ``skill/plugin/llm/llm-client.ts::CHEAP_MODEL_CANDIDATES_BY_PROVIDER``
#: entry-for-entry (tests/test_extraction_model_defaults.py checks it) so
#: the same z.ai Coding-plan user gets the SAME extraction model on
#: OpenClaw and Hermes: Pedro's "one provider, both clients" invariant.
#:
#: zai: ``glm-5.3-flash`` is the better extractor (internal benchmark,
#: 2026-10) and is included in the Coding plan; ``glm-4.5-flash`` is the
#: older workhorse. Standard (PAYG) endpoint: see
#: :data:`_ZAI_STANDARD_EXTRACTION_CANDIDATES`.
#:
#: anthropic: ``claude-haiku-4-5-20251001`` (date-pinned, as in the TS
#: plugin since 3.3.1).
#:
#: gemini / google: ``gemini-2.5-flash-lite``; the previous value
#: ``gemini-flash-lite`` is not a Gemini model id. ``gemini-flash-lite-latest``
#: (Google's alias for the newest Flash-Lite) is the fallback.
#:
#: openrouter: OpenRouter's slug for Haiku 4.5 is ``anthropic/claude-haiku-4.5``;
#: the dated Anthropic id stays as the second try.
_EXTRACTION_MODEL_CANDIDATES_BY_PROVIDER: dict[str, tuple[str, ...]] = {
    "zai": ("glm-5.3-flash", "glm-4.5-flash"),
    "anthropic": ("claude-haiku-4-5-20251001",),
    "openai": ("gpt-4.1-mini",),
    "gemini": ("gemini-2.5-flash-lite", "gemini-flash-lite-latest"),
    "google": ("gemini-2.5-flash-lite", "gemini-flash-lite-latest"),
    "mistral": ("mistral-small-latest",),
    "groq": ("llama-3.3-70b-versatile",),
    "deepseek": ("deepseek-chat",),
    "openrouter": ("anthropic/claude-haiku-4.5", "anthropic/claude-haiku-4-5-20251001"),
    "xai": ("grok-2",),
    "together": ("meta-llama/Llama-3.3-70B-Instruct-Turbo",),
    "cerebras": ("llama3.3-70b",),
}

#: z.ai Standard (PAYG) endpoint candidates. Measured 2026-10-29 with a
#: real key: ``glm-5.3-flash`` is paid there (HTTP 429 / code 1113
#: "Insufficient balance" without a balance) while ``glm-4.5-flash`` is
#: free, so PAYG users are not silently billed for extraction.
_ZAI_STANDARD_EXTRACTION_CANDIDATES: tuple[str, ...] = ("glm-4.5-flash",)

#: First candidate per provider. Kept for callers and tests that want a
#: single default; mirrors the TS plugin's ``CHEAP_MODEL_BY_PROVIDER``.
_DEFAULT_EXTRACTION_MODEL_BY_PROVIDER: dict[str, str] = {
    provider: candidates[0]
    for provider, candidates in _EXTRACTION_MODEL_CANDIDATES_BY_PROVIDER.items()
}


def default_extraction_candidates(provider: str, base_url: str = "") -> tuple[str, ...]:
    """Built-in candidates for ``provider`` on ``base_url`` (``()`` if none).

    Only z.ai is endpoint-dependent today. An unknown or empty base URL
    gets the provider's default list (for z.ai that is Coding, which is
    also :func:`get_zai_base_url`'s default).
    """
    provider_lower = (provider or "").strip().lower()
    if provider_lower == "zai" and (base_url or "").rstrip("/") == ZAI_STANDARD_BASE_URL:
        return _ZAI_STANDARD_EXTRACTION_CANDIDATES
    return _EXTRACTION_MODEL_CANDIDATES_BY_PROVIDER.get(provider_lower, ())


def is_cheap_model(model: str) -> bool:
    """Word-boundary check: does the model name signal cheap tier?

    Used by :func:`extraction_model_plan` to short-circuit when the user
    already chats on a cheap model (e.g. ``glm-4.5-flash`` or
    ``gpt-4.1-mini``).

    Word-boundary so ``gemini-2.5-pro`` is NOT mis-detected as cheap
    just because it contains ``mini``. Mirrors the rc.22 fix that
    landed in the OpenClaw plugin.
    """
    if not model:
        return False
    return _CHEAP_INDICATOR_RE.search(model) is not None


@dataclass(frozen=True)
class ExtractionModelPlan:
    """Ordered extraction models to try, and why the first one was chosen.

    ``candidates`` always ends with the user's chat model (deduplicated),
    so the last resort is the model the user already runs. ``source`` is
    one of ``env`` / ``setting`` / ``chat-model-cheap`` / ``default`` /
    ``chat-model``; surfaced by ``totalreclaw_status``.
    """

    candidates: tuple[str, ...]
    source: str


def _dedupe(models: list[str]) -> tuple[str, ...]:
    out: list[str] = []
    for m in models:
        if m and m not in out:
            out.append(m)
    return tuple(out)


def extraction_model_plan(
    provider: str, chat_model: str, base_url: str = ""
) -> ExtractionModelPlan:
    """Resolve the ordered extraction-model candidates.

    Precedence (first hit wins):
      1. ``TOTALRECLAW_EXTRACTION_MODEL`` env var (operator override).
      2. The user's setting in ``~/.totalreclaw/settings.json`` (written by
         the ``totalreclaw_set_extraction_model`` tool / ``totalreclaw
         extraction-model`` CLI). Read on every call, so a change applies
         on the next extraction without a restart.
      3. The chat model itself when its name already signals a cheap tier
         (``flash``, ``mini``, ``haiku``... at a word boundary).
      4. The built-in per-provider, per-endpoint candidates
         (:func:`default_extraction_candidates`).
      5. The chat model, for providers with no built-in default.

    Every plan ends with the chat model, so an unusable pick degrades to
    the model the user already runs rather than to no extraction.

    Same-provider rule: every candidate swaps into the user's existing
    :class:`LLMConfig` with NO change to ``api_key``, ``base_url``, or
    ``api_format``.
    """
    override = os.environ.get("TOTALRECLAW_EXTRACTION_MODEL", "").strip()
    if override:
        return ExtractionModelPlan(_dedupe([override, chat_model]), "env")
    try:
        from totalreclaw.user_settings import get_extraction_model

        setting = get_extraction_model()
    except Exception:  # never let a settings problem break extraction
        setting = None
    if setting:
        return ExtractionModelPlan(_dedupe([setting, chat_model]), "setting")
    if is_cheap_model(chat_model):
        return ExtractionModelPlan(_dedupe([chat_model]), "chat-model-cheap")
    defaults = default_extraction_candidates(provider, base_url)
    if defaults:
        return ExtractionModelPlan(_dedupe([*defaults, chat_model]), "default")
    # Unknown provider: use whatever the user configured. Better to
    # over-pay for extraction than to silently disable it.
    return ExtractionModelPlan(_dedupe([chat_model]), "chat-model")


def cheap_extraction_model_for(provider: str, chat_model: str, base_url: str = "") -> str:
    """Return the first extraction candidate (see :func:`extraction_model_plan`).

    Kept for existing callers; it does not consult the runtime fallback
    state. Use :func:`resolve_extraction_model` for the model that will
    actually be used next.
    """
    return extraction_model_plan(provider, chat_model, base_url).candidates[0]


# ---------------------------------------------------------------------------
# Runtime fallback state (2.5.3rc4).
#
# When an extraction candidate proves unusable for this user (model not
# found, not permitted, no balance, persistently empty), it is skipped for
# a while so later turns go straight to the next candidate instead of
# re-probing. Process-local on purpose: a restart (new key, new plan)
# re-probes once, which costs one failed round trip.
# ---------------------------------------------------------------------------

#: (base_url, model) -> monotonic time until which the model is skipped.
#: ``math.inf`` for a definitive "this model does not exist / is not
#: allowed"; a cooldown for signals that could be temporary.
_UNUSABLE_EXTRACTION_MODELS: dict[tuple[str, str], float] = {}

#: (base_url, model) -> consecutive empty responses.
_EMPTY_STREAKS: dict[tuple[str, str], int] = {}

#: Consecutive empty responses after which a candidate is skipped.
_EMPTY_STREAK_LIMIT = 2

#: Last (base_url, model) announced in the ``extraction_model=`` INFO line,
#: so the gateway log shows each change once instead of every turn.
_LAST_ANNOUNCED_EXTRACTION_MODEL: list[tuple[str, str]] = []

#: How long a soft-failed candidate (1113 / empty) is skipped. z.ai also
#: reports Coding-plan rate limits with code 1113, so it must not be a
#: permanent downgrade; after this the preferred model is tried again.
_SOFT_FALLBACK_COOLDOWN_S = 30 * 60.0


def reset_extraction_fallback_state() -> None:
    """Forget every runtime fallback decision (used when the user changes
    the extraction model, and by tests)."""
    _UNUSABLE_EXTRACTION_MODELS.clear()
    _EMPTY_STREAKS.clear()
    _LAST_ANNOUNCED_EXTRACTION_MODEL.clear()
    _HERMES_EMPTY_REPLIES.clear()


def _fallback_key(base_url: str, model: str) -> tuple[str, str]:
    return ((base_url or "").rstrip("/"), model)


def _is_skipped(base_url: str, model: str) -> bool:
    until = _UNUSABLE_EXTRACTION_MODELS.get(_fallback_key(base_url, model))
    if until is None:
        return False
    if until > _time.monotonic():
        return True
    del _UNUSABLE_EXTRACTION_MODELS[_fallback_key(base_url, model)]
    return False


def _mark_unusable(base_url: str, model: str, *, soft: bool) -> None:
    _UNUSABLE_EXTRACTION_MODELS[_fallback_key(base_url, model)] = (
        _time.monotonic() + _SOFT_FALLBACK_COOLDOWN_S if soft else math.inf
    )


def usable_extraction_candidates(
    plan: ExtractionModelPlan, base_url: str
) -> tuple[str, ...]:
    """``plan.candidates`` minus the ones currently skipped. The last
    candidate (the chat model) is never skipped."""
    *head, last = plan.candidates
    return tuple(m for m in head if not _is_skipped(base_url, m)) + (last,)


def resolve_extraction_model(
    chat_config: LLMConfig, *, provider_hint: Optional[str] = None
) -> tuple[str, str]:
    """``(model, source)`` that the next extraction will use.

    ``source`` is the plan source, or ``fallback`` when runtime fallback
    has moved past the plan's first choice.
    """
    provider = (provider_hint or _infer_provider_from_base_url(chat_config.base_url)).lower()
    plan = extraction_model_plan(provider, chat_config.model, chat_config.base_url)
    model = usable_extraction_candidates(plan, chat_config.base_url)[0]
    return model, (plan.source if model == plan.candidates[0] else "fallback")


def derive_extraction_config(
    chat_config: LLMConfig, *, provider_hint: Optional[str] = None
) -> LLMConfig:
    """Build the extraction-side :class:`LLMConfig` from a chat config.

    Reuses the chat config's API key, endpoint and auth shape verbatim and
    swaps the model for the next usable extraction candidate
    (:func:`resolve_extraction_model`).

    ``provider_hint`` is required when the chat config doesn't carry
    a provider name directly (LLMConfig only has base_url + api_format).
    Callers that resolved provider during config detection (e.g.
    ``read_hermes_llm_config``) can pass it through; otherwise we
    infer from base_url substring.
    """
    model, _source = resolve_extraction_model(chat_config, provider_hint=provider_hint)
    # Same provider, same key, same api_format, SAME ENDPOINT.
    # Pedro 2026-04-26: extraction stays on the SAME endpoint the user
    # configured for chat. The candidates are chosen per endpoint
    # (:func:`default_extraction_candidates`); re-resolving the endpoint
    # from the model family would drift from the user's pinned
    # ``ZAI_BASE_URL`` / ``OPENAI_BASE_URL`` and their key's scope.
    return _dc_replace(chat_config, model=model)


def describe_extraction_model(
    chat_config: Optional[LLMConfig], *, provider_hint: Optional[str] = None
) -> dict[str, Any]:
    """JSON-safe summary of the extraction model for status surfaces.

    ``{"model", "source", "chat_model", "candidates", "base_url"}``; ``source`` is
    ``env`` / ``setting`` / ``chat-model-cheap`` / ``default`` /
    ``chat-model`` / ``fallback``, or ``unavailable`` when no chat config
    resolves (extraction is disabled). Never includes the API key.
    """
    if chat_config is None:
        return {
            "model": None, "source": "unavailable", "chat_model": None, "candidates": [],
            "base_url": None, "reason": llm_unavailable_reason(),
        }
    provider = (provider_hint or _infer_provider_from_base_url(chat_config.base_url)).lower()
    plan = extraction_model_plan(provider, chat_config.model, chat_config.base_url)
    model, source = resolve_extraction_model(chat_config, provider_hint=provider_hint)
    return {
        "model": model,
        "source": source,
        "chat_model": chat_config.model,
        "candidates": list(plan.candidates),
        "base_url": _shown_url(chat_config.base_url),
        **_through_hermes(chat_config.hermes_provider),
    }


def _through_hermes(provider: str) -> dict[str, str]:
    """What the status adds for a provider that Hermes calls for us."""
    if not provider:
        return {}
    info = {"provider": provider, "through": "Hermes"}
    empty = _HERMES_EMPTY_REPLIES.get(provider, 0)
    if empty >= _HERMES_EMPTY_LIMIT:
        info["reason"] = (
            f"the last {empty} replies from Hermes for provider {provider} held no answer: "
            "chats wait until it answers"
        )
    return info


def _infer_provider_from_base_url(base_url: str) -> str:
    """Best-effort provider name from base URL.

    Used when ``derive_extraction_config`` doesn't get an explicit
    ``provider_hint``. Substring match against known provider hosts;
    falls back to "" (which makes ``cheap_extraction_model_for``
    return the user's chat model unchanged).
    """
    if not base_url:
        return ""
    lower = base_url.lower()
    if "z.ai" in lower:
        return "zai"
    if "api.openai.com" in lower:
        return "openai"
    if "api.anthropic.com" in lower:
        return "anthropic"
    if "groq.com" in lower:
        return "groq"
    if "deepseek.com" in lower:
        return "deepseek"
    if "openrouter.ai" in lower:
        return "openrouter"
    if "googleapis.com" in lower or "generativelanguage" in lower:
        return "gemini"
    if "mistral.ai" in lower:
        return "mistral"
    if "x.ai" in lower:
        return "xai"
    if "together.xyz" in lower:
        return "together"
    return ""


def _zai_env_base_url(env_vars: Optional[dict] = None) -> str:
    """Explicit z.ai endpoint from ``ZAI_BASE_URL`` then ``GLM_BASE_URL``
    (process env, or the Hermes ``.env`` dict when given), or ``""``.

    ``GLM_BASE_URL`` is the variable Hermes itself reads for its zai
    provider, so a Hermes install configured for the Coding plan
    typically carries ``GLM_BASE_URL=https://api.z.ai/api/coding/paas/v4``.
    """
    env_vars = env_vars or {}
    for name in ("ZAI_BASE_URL", "GLM_BASE_URL"):
        raw = (env_vars.get(name) or os.environ.get(name) or "").strip()
        if raw:
            return raw.rstrip("/")
    return ""


def resolve_zai_base_url(
    env_vars: Optional[dict] = None, config_base_url: str = ""
) -> tuple[str, bool]:
    """``(base_url, pinned)`` for a z.ai chat config.

    Precedence:
      1. ``ZAI_BASE_URL`` (env or Hermes ``.env``): TotalReclaw's override.
      2. The endpoint in Hermes' own config (``config.yaml`` model
         ``base_url``, or the ``auth.json`` credential's ``base_url``).
      3. ``GLM_BASE_URL`` (env or Hermes ``.env``).
      4. The Coding endpoint, NOT pinned, so the 1113 endpoint flip in
         :func:`chat_completion` can still rescue a PAYG key that never
         configured an endpoint.
    """
    env_vars = env_vars or {}
    zai_override = (env_vars.get("ZAI_BASE_URL") or os.environ.get("ZAI_BASE_URL") or "").strip()
    if zai_override:
        return zai_override.rstrip("/"), True
    if config_base_url and config_base_url.strip():
        return config_base_url.strip().rstrip("/"), True
    explicit = _zai_env_base_url(env_vars)
    if explicit:
        return explicit, True
    return ZAI_CODING_BASE_URL, False


def get_zai_base_url() -> str:
    """Resolve the zai base URL for CHAT (user-facing) calls.

    Precedence:
      1. ``ZAI_BASE_URL`` env var (explicit operator override)
      2. ``GLM_BASE_URL`` env var (what Hermes itself uses for zai)
      3. Default: coding endpoint (coding-plan-biased; the rc.3
         auto-fallback hops to the standard endpoint on an
         "Insufficient balance" 429 unless the endpoint was configured).

    Documented in Hermes SKILL.md — GLM Coding Plan users can leave
    unset; PAYG users SHOULD set ``ZAI_BASE_URL=https://api.z.ai/api/paas/v4``
    to avoid the fallback round-trip on every first call.

    Note: extraction-side endpoint resolution is handled by
    :func:`derive_extraction_config`, which picks the same endpoint
    as the user's chat config (per Pedro 2026-04-26 — extraction
    reuses the user's provider+endpoint, only the model swaps to the
    cheap pick). This helper is for chat-side resolution only.
    """
    return _zai_env_base_url() or ZAI_CODING_BASE_URL


# Provider detection: (provider, env_vars, default_base_url, api_format)
# No hardcoded model names — uses whatever the user configured via their
# agent framework. This resolves the CHAT config; the extraction model is
# derived from it by :func:`extraction_model_plan`. (TOTALRECLAW_LLM_MODEL
# was removed in the v1 env cleanup.)
#
# NOTE: zai's base URL is looked up lazily via :func:`get_zai_base_url` at
# config-resolution time so ``ZAI_BASE_URL`` propagates without a module
# re-import. This table is kept for the non-zai providers.
PROVIDERS = [
    ("zai", ["ZAI_API_KEY", "GLM_API_KEY", "Z_AI_API_KEY"], ZAI_CODING_BASE_URL, "openai"),
    ("anthropic", ["ANTHROPIC_API_KEY"], "https://api.anthropic.com/v1", "anthropic"),
    ("openai", ["OPENAI_API_KEY"], "https://api.openai.com/v1", "openai"),
    ("groq", ["GROQ_API_KEY"], "https://api.groq.com/openai/v1", "openai"),
    ("deepseek", ["DEEPSEEK_API_KEY"], "https://api.deepseek.com/v1", "openai"),
    ("openrouter", ["OPENROUTER_API_KEY"], "https://openrouter.ai/api/v1", "openai"),
    ("gemini", ["GEMINI_API_KEY", "GOOGLE_API_KEY"], "https://generativelanguage.googleapis.com/v1beta/openai", "openai"),
    ("mistral", ["MISTRAL_API_KEY"], "https://api.mistral.ai/v1", "openai"),
    ("xai", ["XAI_API_KEY"], "https://api.x.ai/v1", "openai"),
    ("together", ["TOGETHER_API_KEY"], "https://api.together.xyz/v1", "openai"),
]


# Map Hermes provider names to (API key candidates, default base URL).
# Kept aligned with ``PROVIDERS`` above — if you add a provider there,
# add it here too.
_HERMES_PROVIDER_KEY_MAP = {
    "zai": (["GLM_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY"], ZAI_CODING_BASE_URL),
    "openai": (["OPENAI_API_KEY"], "https://api.openai.com/v1"),
    "anthropic": (["ANTHROPIC_API_KEY"], "https://api.anthropic.com/v1"),
    "openrouter": (["OPENROUTER_API_KEY"], "https://openrouter.ai/api/v1"),
    "groq": (["GROQ_API_KEY"], "https://api.groq.com/openai/v1"),
    "deepseek": (["DEEPSEEK_API_KEY"], "https://api.deepseek.com/v1"),
    "mistral": (["MISTRAL_API_KEY"], "https://api.mistral.ai/v1"),
    "gemini": (["GEMINI_API_KEY", "GOOGLE_API_KEY"], "https://generativelanguage.googleapis.com/v1beta/openai"),
    "xai": (["XAI_API_KEY"], "https://api.x.ai/v1"),
    "together": (["TOGETHER_API_KEY"], "https://api.together.xyz/v1"),
    "lmstudio": (["LM_API_KEY"], "http://127.0.0.1:1234/v1"),
}

#: Other names Hermes accepts for a provider in ``model.provider``.
_HERMES_PROVIDER_ALIASES = {
    "glm": "zai", "z-ai": "zai", "z.ai": "zai", "zhipu": "zai",
    "claude": "anthropic",
    "openai-api": "openai",
    "google": "gemini", "google-gemini": "gemini", "google-ai-studio": "gemini",
    "x-ai": "xai", "x.ai": "xai", "grok": "xai",
    "ollama": "custom", "local": "custom", "vllm": "custom",
    "llamacpp": "custom", "llama.cpp": "custom", "llama-cpp": "custom",
}

#: What a local server without authentication gets (Hermes sends the same).
_NO_KEY = "no-key-required"


def is_zai_balance_error(message: str) -> bool:
    """Detect the zai "Insufficient balance" error signature (case-insensitive)."""
    if not message:
        return False
    m = message.lower()
    return "insufficient balance" in m or "no resource package" in m


def zai_fallback_base_url(current_base_url: str) -> Optional[str]:
    """Pick the OTHER zai endpoint when the current one returns a balance error.

    Returns ``None`` when ``current_base_url`` is neither of the known zai
    endpoints — the caller should then skip the fallback branch and fall
    back on normal retries.
    """
    if not current_base_url:
        return None
    normalized = current_base_url.rstrip("/")
    if normalized == ZAI_CODING_BASE_URL:
        return ZAI_STANDARD_BASE_URL
    if normalized == ZAI_STANDARD_BASE_URL:
        return ZAI_CODING_BASE_URL
    return None


def _hermes_home() -> Path:
    """The Hermes home of this process or, outside Hermes, of the active profile.

    Order: the override Hermes binds per turn (multi-profile gateway),
    ``HERMES_HOME``, the profile named in ``~/.hermes/active_profile``,
    ``~/.hermes``.
    """
    constants = _sys.modules.get("hermes_constants")
    override = getattr(constants, "get_hermes_home_override", lambda: None)()
    explicit = str(override or os.environ.get("HERMES_HOME", "")).strip()
    if explicit:
        return Path(os.path.expandvars(explicit)).expanduser()
    root = Path.home() / ".hermes"
    try:
        name = (root / "active_profile").read_text(encoding="utf-8-sig").strip()
    except (OSError, UnicodeDecodeError):
        name = ""
    if re.fullmatch(r"[A-Za-z0-9_-]+", name) and (root / "profiles" / name).is_dir():
        return root / "profiles" / name
    return root


SEVERAL_PROFILES_REASON = (
    "this Hermes process serves several profiles, so automatic memory is off"
)


_told_no_multiplex_check = False
_served_another = False


def several_profiles() -> bool:
    """One Hermes process serves several profiles (``multiplex_profiles``).

    Threads and process variables then do not say which profile they work for,
    so nothing runs by itself. A failure of Hermes' own check counts as yes.
    """
    global _told_no_multiplex_check, _served_another
    scope = _sys.modules.get("agent.secret_scope")
    active = getattr(scope, "is_multiplex_active", None)
    if scope is not None and active is None and not _told_no_multiplex_check:
        _told_no_multiplex_check = True
        logger.warning(
            "TotalReclaw: this Hermes does not say whether it serves several profiles "
            "(agent.secret_scope.is_multiplex_active is missing); it is taken to serve one."
        )
    try:
        # A turn of another profile was here: its text can still wait in this
        # process, so a yes stays until the process ends.
        routed = getattr(scope, "serves_routed_profile", None)
        _served_another = _served_another or bool(routed and routed())
        return _served_another or bool(active and active())
    except Exception:  # noqa: BLE001
        return True


def _hermes_install() -> Optional[tuple[Path, Optional[Path]]]:
    """``(home, config.yaml or None)`` when there is a Hermes config, else None.

    ``$HERMES_CONFIG`` (full file path) wins, then the Hermes home, then the
    XDG locations.
    """
    override = os.environ.get("HERMES_CONFIG")
    if override and Path(override).expanduser().exists():
        path = Path(override).expanduser()
        return path.parent, path
    home = _hermes_home()
    if (home / "config.yaml").exists():
        return home, home / "config.yaml"
    # A bare ``.env`` or ``auth.json`` counts only inside Hermes or for a named home.
    inside = "hermes_constants" in _sys.modules or os.environ.get("HERMES_HOME", "").strip()
    if inside and any((home / name).exists() for name in ("auth.json", ".env")):
        return home, None
    if os.environ.get("HERMES_HOME", "").strip():
        return None
    xdg = os.environ.get("XDG_CONFIG_HOME")
    for base in ([Path(xdg).expanduser()] if xdg else []) + [Path.home() / ".config"]:
        path = base / "hermes" / "config.yaml"
        if path.exists():
            return path.parent, path
    return None


def _env_value(raw: str) -> str:
    """A ``.env`` value as Hermes reads it: inline comment off, quotes undone."""
    value = raw.strip()
    quote = value[:1]
    if quote in ("'", '"'):
        i = 1
        while i < len(value):
            if quote == '"' and value[i] == "\\":
                i += 2
                continue
            if value[i] == quote:
                if value[i + 1 :].lstrip().startswith("#"):
                    value = value[: i + 1]
                break
            i += 1
    else:
        value = re.split(r"\s+#", value, maxsplit=1)[0].strip()
    if len(value) >= 2 and value[0] == value[-1] == '"':
        return re.sub(r'\\(["\\])', r"\1", value[1:-1])
    if len(value) >= 2 and value[0] == value[-1] == "'":
        return value[1:-1]
    return value


def _read_hermes_env_file(env_path: Path) -> dict[str, str]:
    """Parse a Hermes ``.env`` the way Hermes does (BOM, ``export``, comments)."""
    env_vars: dict[str, str] = {}
    try:
        raw = env_path.read_bytes().removeprefix(b"\xef\xbb\xbf")
    except OSError:
        return env_vars
    try:
        content = raw.decode("utf-8")
    except UnicodeDecodeError:
        content = raw.decode("latin-1")
    for line in content.splitlines():
        line = line.strip()
        if line.startswith("export "):
            line = line[len("export ") :].lstrip()
        key, sep, value = line.partition("=")
        if sep and key.strip() and not line.startswith("#"):
            env_vars[key.strip()] = _env_value(value)
    return env_vars


def _read_hermes_auth_json(auth_path: Path) -> Optional[dict]:
    """Parse ``~/.hermes/auth.json`` into a dict, or return ``None``.

    Hermes 0.10.0 moved active-provider credentials out of ``config.yaml``
    and into ``auth.json::credential_pool``. We read the whole JSON and
    let the caller pick what it needs; on any parse / IO error we return
    ``None`` and the caller falls through to the next resolution path.
    """
    if not auth_path.exists():
        return None
    try:
        return json.loads(auth_path.read_text())
    except (OSError, ValueError) as e:
        logger.debug("_read_hermes_auth_json: %s unparseable (%s)", auth_path, e)
        return None


def _auth_stores(home: Path) -> list[dict]:
    """``auth.json`` of the home and, for a profile, the shared one (Hermes
    reads it for what the profile has no entry for)."""
    paths = [home / "auth.json"]
    if home.parent.name == "profiles":
        paths.append(home.parent.parent / "auth.json")
    return [a for a in map(_read_hermes_auth_json, paths) if isinstance(a, dict)]


def _put_aside(home: Path, provider: str, shown: str) -> str:
    """The reason when Hermes holds a stored key of ``provider`` and has put
    every one aside, else ``""``."""
    for auth in _auth_stores(home):
        pool = auth.get("credential_pool")
        rows = [
            row
            for name, creds in (pool.items() if isinstance(pool, dict) else [])
            if _HERMES_PROVIDER_ALIASES.get(str(name).lower(), str(name).lower()) == provider
            for row in (creds if isinstance(creds, list) else [])
            if isinstance(row, dict) and row.get("access_token")
        ]
        if not rows:
            continue
        if not all(_used_up(row) for row in rows):
            return ""
        if all(row.get("last_status") == "dead" for row in rows):
            return (
                f"Hermes has marked the stored key of provider {shown} as no longer valid: "
                "sign in to it again in Hermes"
            )
        return (
            f"Hermes has marked the stored key of provider {shown} as used up and pauses it: "
            "check the plan at the provider, or the address (model.base_url)"
        )
    return ""


class _PoolEntry(NamedTuple):
    token: str  #: ``""`` when several differ and the file does not rank them
    url: str
    from_env: bool  #: Hermes' copy of an environment key


def _used_up(entry: dict) -> bool:
    """Hermes marked this key as exhausted and its pause is not over."""
    if entry.get("last_status") == "dead":
        return True
    if entry.get("last_status") != "exhausted":
        return False
    for key, pause in (("last_error_reset_at", 0), ("last_status_at", 3600)):
        value = entry.get(key)
        if isinstance(value, str):
            try:
                value = datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
            except ValueError:
                value = None
        if isinstance(value, (int, float)) and value:
            return _time.time() < value + pause
    return True


def _pool_credentials(home: Path) -> dict[str, _PoolEntry]:
    """Per provider the ``credential_pool`` entry Hermes takes first: the
    lowest ``priority`` among those not used up."""
    found: dict[str, _PoolEntry] = {}
    for auth in _auth_stores(home):
        pool = auth.get("credential_pool")
        for name, creds in (pool.items() if isinstance(pool, dict) else []):
            entries = [
                c for c in (creds if isinstance(creds, list) else [])
                if isinstance(c, dict) and isinstance(c.get("access_token"), str)
                and c["access_token"] and not _used_up(c)
            ]
            if not entries:
                continue
            provider = str(name).lower()
            provider = _HERMES_PROVIDER_ALIASES.get(provider, provider)
            if len({c["access_token"] for c in entries}) > 1:
                if not all(isinstance(c.get("priority"), int) for c in entries):
                    found.setdefault(provider, _PoolEntry("", "", False))
                    continue
                entries = sorted(entries, key=lambda c: c["priority"])
            url = entries[0].get("base_url")
            found.setdefault(provider, _PoolEntry(
                entries[0]["access_token"],
                url if isinstance(url, str) else "",
                str(entries[0].get("source") or "").startswith("env:"),
            ))
    return found


def _stored_addresses(home: Path, provider: str) -> set[str]:
    """The addresses of the usable stored sign-ins of ``provider``, ``""`` for
    one that names none, from the first store that has one (as
    :func:`_pool_credentials`). Hermes moves on to the next sign-in when a key
    is refused."""
    found: set[str] = set()
    for auth in _auth_stores(home):
        pool = auth.get("credential_pool")
        rows = pool.get(provider) if isinstance(pool, dict) else None
        usable = [
            row for row in (rows if isinstance(rows, list) else [])
            if isinstance(row, dict) and isinstance(row.get("access_token"), str)
            and row["access_token"] and not _used_up(row)
        ]
        for row in usable:
            url = row.get("base_url")
            found.add(url.rstrip("/") if isinstance(url, str) else "")
        if usable:
            break
    return found


def _active_provider(home: Path) -> str:
    for auth in _auth_stores(home):
        name = auth.get("active_provider")
        if isinstance(name, str) and name.strip():
            name = name.strip().lower()
            return _HERMES_PROVIDER_ALIASES.get(name, name)
    return ""


def _resolve_hermes_model_from_runtime_env(
    provider_lower: str, env_vars: dict[str, str]
) -> str:
    """Resolve the active model name from Hermes runtime env vars.

    Checks the provider-specific candidates from
    :data:`_PROVIDER_MODEL_ENV_VARS` (e.g. ``ZAI_MODEL`` for zai) plus the
    generic ``HERMES_MODEL`` fallback. ``env_vars`` is the parsed
    ``~/.hermes/.env`` dict; it wins over process env so a stale
    ``OPENAI_MODEL`` export from an earlier shell can't shadow the
    current Hermes session model.
    """
    candidates = _PROVIDER_MODEL_ENV_VARS.get(
        provider_lower,
        # Unknown provider — fall back to generic vars only.
        ["HERMES_MODEL", "LLM_MODEL"],
    )
    for name in candidates:
        val = env_vars.get(name) or os.environ.get(name)
        if val and val.strip():
            return val.strip()
    # Final generic fallback in case the provider table is out of date.
    for name in ("HERMES_MODEL", "LLM_MODEL"):
        val = env_vars.get(name) or os.environ.get(name)
        if val and val.strip():
            return val.strip()
    return ""


def _extract_base_url(cfg: dict) -> str:
    """The endpoint Hermes' ``config.yaml`` names for the active model:
    ``model.base_url`` (Hermes' shape) or a top-level ``base_url``."""
    model_cfg = cfg.get("model") if isinstance(cfg.get("model"), dict) else {}
    for value in (model_cfg.get("base_url"), cfg.get("base_url")):
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _config_provider_and_model(cfg: dict) -> tuple[str, str]:
    """Provider and model of ``config.yaml``; ``""`` for what it does not name.

    Accepts top-level ``provider:`` / ``model:`` and Hermes' nested
    ``model: {provider, default}`` (``model.model`` wins over ``default``,
    internal#395).
    """
    nested = cfg.get("model") if isinstance(cfg.get("model"), dict) else {}

    def text(*values: object) -> str:
        return next((v.strip() for v in values if isinstance(v, str) and v.strip()), "")

    return (
        text(nested.get("provider"), cfg.get("provider")),
        text(cfg.get("model"), nested.get("model"), nested.get("default")),
    )


def _expand(value: object, env: dict[str, str]) -> str:
    """A ``config.yaml`` string with Hermes' ``${VAR}`` references filled in."""
    if not isinstance(value, str):
        return ""
    return re.sub(
        r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}",
        lambda m: env.get(m.group(1)) or os.environ.get(m.group(1), ""),
        value.strip(),
    )


def _unset_variables(value: object, env: dict[str, str]) -> list[str]:
    """The ``${VAR}`` names in ``value`` that have no value."""
    names = re.findall(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}", value if isinstance(value, str) else "")
    return [n for n in names if not (env.get(n) or os.environ.get(n))]


def _named_endpoint(cfg: dict, name: str, address: str = "") -> Optional[dict]:
    """The user's own entry under ``providers:`` or ``custom_providers:`` that
    is called ``name`` or, for ``address``, is at that address."""
    wanted = name.removeprefix("custom:").strip().lower().replace(" ", "-")
    providers = cfg.get("providers") if isinstance(cfg.get("providers"), dict) else {}
    listed = cfg.get("custom_providers") if isinstance(cfg.get("custom_providers"), list) else []
    for key, entry in [*providers.items(), *(("", e) for e in listed)]:
        if not isinstance(entry, dict) or entry.get("enabled") is False:
            continue
        names = {str(n).strip().lower().replace(" ", "-") for n in (key, entry.get("name")) if n}
        url = entry.get("base_url") or entry.get("url") or entry.get("api")
        if url and (wanted in names or str(url).rstrip("/") == address.rstrip("/")):
            return {**entry, "base_url": url}
    return None


def _speaks_anthropic(url: str) -> bool:
    """Hermes takes a configured address for ``anthropic`` only if it is one."""
    parts = urlparse(url)
    host = (parts.hostname or "").lower()
    return host.endswith((".anthropic.com", ".claude.com", ".azure.com")) or (
        parts.path.rstrip("/").endswith("/anthropic")
    )


def _is_other_providers_address(url: str, provider: str) -> bool:
    """``url`` is at the host of another provider in our table."""
    def host(u: str) -> str:
        return urlparse(u).hostname or ""

    others = {host(u) for p, (_, u) in _HERMES_PROVIDER_KEY_MAP.items() if p != "lmstudio"}
    return host(url) != host(_HERMES_PROVIDER_KEY_MAP[provider][1]) and host(url) in others


def _on_this_machine(url: str) -> bool:
    host = urlparse(url).hostname or ""
    return host in ("localhost", "::1", "0.0.0.0") or re.fullmatch(r"127(\.\d{1,3}){3}", host) is not None


#: For each local server: when it was asked, and the answer.
_local_models: dict[tuple[str, str], tuple[float, str]] = {}
_LOCAL_LIMIT_S = 3.0  # for the whole request: a turn can wait on it
_LOCAL_KEPT_S = 60.0


def _only_local_model(url: str, api_key: str) -> str:
    """The one model of the server on this machine at ``url``, or ``""``. As
    Hermes, for a config that names none. Asks only that address, and keeps the
    answer for a minute."""
    base = url.rstrip("/")
    kept = _local_models.get((base, api_key))
    if kept and _time.monotonic() - kept[0] < _LOCAL_KEPT_S:
        return kept[1]
    found: list[str] = []

    def ask() -> None:
        try:
            response = httpx.get(
                (base if base.endswith("/v1") else base + "/v1") + "/models",
                headers={"Authorization": f"Bearer {api_key}"},
                timeout=_LOCAL_LIMIT_S,
                trust_env=False,  # never through a proxy
            )
            models = response.json().get("data", []) if response.is_success else []
            found.append(str(models[0].get("id") or "") if len(models) == 1 else "")
        except Exception as e:  # its text can hold the address
            logger.debug("local model list not read (%s)", type(e).__name__)

    # httpx limits each read, not the request: the wait here is the limit.
    asking = threading.Thread(target=ask, daemon=True, name="totalreclaw-local-model")
    asking.start()
    asking.join(_LOCAL_LIMIT_S)
    answer = found[0] if found else ""
    _local_models[(base, api_key)] = (_time.monotonic(), answer)
    return answer


def _shown_url(url: str) -> str:
    """``url`` without the parts that can hold a key: user, query, fragment."""
    try:
        parts = urlparse(url)
        return parts._replace(netloc=parts.netloc.rpartition("@")[2], query="", fragment="").geturl()
    except ValueError:
        return "(unreadable address)"


#: Keys that Hermes itself takes as a choice of chat provider. It uses others
#: (Groq, Mistral) for speech, so they decide nothing here.
_HERMES_PICKS_BY_KEY = ("openai", "gemini", "zai", "anthropic", "deepseek", "xai")

#: Keys of providers Hermes can pick that we have no table entry for.
_OTHER_PROVIDER_KEYS = (
    "KIMI_API_KEY", "MINIMAX_API_KEY", "MINIMAX_CN_API_KEY", "NOUS_API_KEY",
    "NVIDIA_API_KEY", "DASHSCOPE_API_KEY", "XIAOMI_API_KEY",
)


def _unnamed_provider(env: dict[str, str], home: Path) -> str:
    """The provider when ``config.yaml`` names none, following Hermes: an
    OpenRouter key, the one provider key, ``auth.json``'s ``active_provider``.
    ``""``: no guess."""
    def is_set(key: str) -> bool:
        return bool(env.get(key) or os.environ.get(key))

    def has_key(provider: str) -> bool:
        return any(is_set(k) for k in _HERMES_PROVIDER_KEY_MAP[provider][0])

    if has_key("openrouter"):
        return "openrouter"
    keyed = [p for p in _HERMES_PICKS_BY_KEY if has_key(p)]
    other = any(is_set(k) for k in _OTHER_PROVIDER_KEYS)
    if len(keyed) == 1 and not other:
        return keyed[0]
    if active := _active_provider(home):
        return active
    if keyed or other:
        return ""
    pool = _pool_credentials(home)
    return next(iter(pool)) if len(pool) == 1 else ""


def _request_shape(provider: str, url: str, api_mode: object) -> tuple[str, str]:
    """``(base_url, api_format)`` our client can post to, from an address as
    Hermes writes it (its Anthropic and Gemini addresses lack our last part)."""
    url = url.rstrip("/")
    if provider == "anthropic" or api_mode == "anthropic_messages" or url.endswith("/anthropic"):
        return (url if url.endswith("/v1") else f"{url}/v1"), "anthropic"
    if url.endswith("/v1beta") and urlparse(url).hostname == "generativelanguage.googleapis.com":
        url += "/openai"
    return url, "openai"


_HERMES_FORMAT = "hermes"

#: Never through Hermes: for these names it can pick a provider by itself.
#: Address variables that Hermes does not name after the provider.
_HERMES_URL_VARS = {"huggingface": "HF_BASE_URL", "kimi-coding": "KIMI_BASE_URL", "openai-codex": "HERMES_CODEX_BASE_URL"}

_NOT_THROUGH_HERMES = frozenset({"", "auto", "main", "moa", "custom", "openrouter", "or"})

_HERMES_CALL_ARGS = frozenset(
    {"provider", "model", "base_url", "messages", "temperature", "max_tokens", "timeout"}
)

#: Replies from Hermes without an answer, per provider, since the last good one.
_HERMES_EMPTY_REPLIES: dict[str, int] = {}
_HERMES_EMPTY_LIMIT = 3


def _hermes_llm_call(provider: str, home: Path) -> Optional[Any]:
    """Hermes' own ``async_call_llm``, or ``None`` when we must not use it.

    Internal to Hermes, so imported only here and checked: it must take what
    we pass, let us shut out other providers (``scoped_runtime_main``) and
    check an address (``resolve_provider_client``), and use our Hermes home.
    """
    if provider in _NOT_THROUGH_HERMES or provider.startswith("custom:"):
        return None
    try:
        module = importlib.import_module("agent.auxiliary_client")
        call = module.async_call_llm
        params = inspect.signature(call).parameters
        if not inspect.iscoroutinefunction(call) or not _HERMES_CALL_ARGS | {"main_runtime"} <= set(params):
            return None
        if any(
            p.default is p.empty
            and p.kind not in (p.VAR_POSITIONAL, p.VAR_KEYWORD)
            and name not in _HERMES_CALL_ARGS
            for name, p in params.items()
        ):
            return None
        if not callable(module.scoped_runtime_main) or "explicit_base_url" not in inspect.signature(
            module.resolve_provider_client
        ).parameters:
            return None
        # Hermes' own aliases: a name must not turn into one of the above.
        normalize = getattr(module, "_normalize_aux_provider", None)
        if callable(normalize) and str(normalize(provider)) in _NOT_THROUGH_HERMES:
            return None
        # Only inside Hermes, with the home it uses now.
        constants = _sys.modules.get("hermes_constants")
        if constants is None or Path(constants.get_hermes_home()).resolve() != home.resolve():
            return None
    except Exception as e:
        logger.debug("Hermes model call not available (%s)", type(e).__name__)
        return None
    return call


def _hermes_client_problem(provider: str, model: str, url: str) -> str:
    """Why Hermes' client for ``provider`` cannot be used, or ``""``: it has no
    sign-in, or it does not go to the host of ``url`` (the user's own address,
    ``""`` for none). No text of a chat is sent."""
    shown = re.sub(r"[^A-Za-z0-9_.:-]", "?", provider)[:64]
    try:
        module = importlib.import_module("agent.auxiliary_client")
        client, _ = module.resolve_provider_client(
            provider, model=model, async_mode=True, explicit_base_url=url or None
        )
        if client is None:
            return f"no sign-in for provider {shown}: sign in to it in Hermes"
        if url:
            got, want = urlparse(str(client.base_url)), urlparse(url)
            if (got.scheme, got.netloc) != (want.scheme, want.netloc):
                return (
                    f"Hermes would not send to your address for provider {shown}: "
                    "check model.base_url"
                )
    except Exception as e:  # its text can hold a key or an address
        logger.debug("Hermes client check failed (%s)", type(e).__name__)
        return f"Hermes could not check provider {shown} ({type(e).__name__}): see its log"
    return ""


def _readable(*urls: str) -> bool:
    try:
        for url in urls:
            urlparse(url).hostname
    except ValueError:  # its text can hold the address: never passed on
        return False
    return True


def _resolve_from_hermes(
    home: Path, config_path: Optional[Path]
) -> tuple[Optional[LLMConfig], str]:
    """``(config, "")`` for the provider Hermes is set to, else ``(None, why)``.

    The rule: the provider, key and address Hermes itself would use for this
    config, or no call. Address: ``model.base_url``, that provider's variable,
    its default; when the first two differ, no call. A key never goes to
    another provider's address. The reason never holds a key or an address.
    """
    if several_profiles():
        return None, SEVERAL_PROFILES_REASON
    cfg: object = {}
    if config_path is not None:
        try:
            import yaml

            with open(config_path) as f:
                cfg = yaml.safe_load(f) or {}
        except Exception as e:  # unreadable: never guess a provider
            logger.debug("Hermes config.yaml unreadable (%s)", type(e).__name__)
            cfg = None
    if not isinstance(cfg, dict):
        return None, "config.yaml cannot be read"
    env = _read_hermes_env_file(home / ".env")
    model_cfg = cfg.get("model") if isinstance(cfg.get("model"), dict) else {}
    name, model = _config_provider_and_model(cfg)
    config_url = _expand(_extract_base_url(cfg), env)

    def var(key: str) -> str:
        return (env.get(key) or os.environ.get(key) or "").strip()

    name = name.lower()
    if not name:  # Hermes: config first, then this variable
        name = var("HERMES_INFERENCE_PROVIDER").lower()
    # A provider the user or Hermes named, which Hermes may be asked to call.
    named_in_config = name not in ("", "auto")
    own_call = ""
    if name in ("", "auto"):
        if config_url:
            name = "custom"
        else:
            name = _unnamed_provider(env, home)
            # An explicit ``active_provider`` is a choice, as for Hermes.
            named_in_config = bool(name) and name == _active_provider(home)
            if not name:
                return None, "it names no model provider: set model.provider in config.yaml"
    named = _named_endpoint(cfg, name)
    unset = _unset_variables(_extract_base_url(cfg), env) + _unset_variables(
        (named or {}).get("base_url"), env
    )
    if unset:
        return None, f"the provider's address uses {unset[0]}, which is not set"
    builtin = _HERMES_PROVIDER_ALIASES.get(name, name)
    shown = re.sub(r"[^A-Za-z0-9_.:-]", "?", name)[:64]
    if name.startswith("custom:") and not named:
        return None, f"no entry for provider {shown} under providers or custom_providers"
    provider = "custom" if named else builtin
    pinned = False
    api_mode = model_cfg.get("api_mode")

    if provider == "custom" or provider.startswith("custom:"):
        provider = "custom"
        url = _expand((named or {}).get("base_url"), env)
        if not url:
            other = var("CUSTOM_BASE_URL").rstrip("/")
            if config_url and other and other != config_url.rstrip("/"):
                return None, f"provider {shown} has two addresses: model.base_url and CUSTOM_BASE_URL differ"
            url = config_url or other
        if not url and name == "ollama":
            url = "http://127.0.0.1:11434/v1"
        pinned = True  # the user's address: never swapped
        if not url:
            return None, f"provider {shown} has no address: set model.base_url in config.yaml"
        entry = named or _named_endpoint(cfg, name, url) or {}
        api_mode = entry.get("api_mode") or entry.get("transport") or api_mode

        def key_of(source: dict) -> str:
            return _expand(source.get("api_key"), env) or var(
                str(source.get("key_env") or source.get("api_key_env") or "")
            )

        # The key of the user's entry, of model.* (unless the entry was picked
        # by name), of the custom provider's variable, or of the pool.
        pooled = _pool_credentials(home).get(name if name.startswith("custom:") else f"custom:{name}")
        api_key = (
            key_of(entry)
            or ("" if named else key_of(model_cfg) or var("CUSTOM_API_KEY"))
            or (pooled[0] if pooled else "")
        )
        model = model or str(entry.get("default_model") or entry.get("model") or "")
    elif provider in _HERMES_PROVIDER_KEY_MAP:
        key_names, default_url = _HERMES_PROVIDER_KEY_MAP[provider]
        env_key = next((var(k) for k in key_names if var(k)), "")
        pooled = _pool_credentials(home).get(provider)
        api_key, pool_url = env_key, ""
        # A stored sign-in comes before the environment, except for the name ``openai``.
        # A stored copy of an environment key gives way to the variable itself.
        stored = bool(pooled and not (env_key and (pooled.from_env or name == "openai")))
        if stored and pooled.token:
            api_key, pool_url = pooled.token, pooled.url.rstrip("/")
        elif stored and not env_key:
            return None, (
                f"several sign-ins for provider {shown} and none is marked active: "
                f"set {key_names[0]} in the Hermes .env"
            )
        else:
            stored = False
        if not api_key and provider == "lmstudio":
            api_key = _NO_KEY
        if not api_key:
            return None, _put_aside(home, provider, shown) or (
                f"no API key for provider {shown}: set {' or '.join(key_names)} "
                "in the Hermes .env"
            )
        url_var = {"lmstudio": "LM_BASE_URL", "zai": "GLM_BASE_URL"}.get(
            provider, f"{provider.upper()}_BASE_URL"
        )
        env_url = var(url_var).rstrip("/")
        if not _readable(config_url, pool_url, env_url):
            return None, f"the address of provider {shown} cannot be read"
        if provider == "anthropic" and config_url and not _speaks_anthropic(config_url):
            config_url = ""  # a leftover of another provider: Hermes ignores it
        if stored and provider != "openrouter":
            env_url = ""  # Hermes reads no address variable for a stored key
        if name == "openai":
            # Hermes reads no model.base_url for this name.
            if config_url and config_url.rstrip("/") != (env_url or default_url):
                return None, (
                    "Hermes does not use model.base_url for provider openai: set "
                    "model.provider to custom or openai-api"
                )
            config_url = ""
        elif config_url and env_url and env_url != config_url.rstrip("/"):
            return None, (
                f"provider {shown} has two addresses: model.base_url and {url_var} differ"
            )
        own = var("ZAI_BASE_URL").rstrip("/") if provider == "zai" else ""
        if own not in (ZAI_CODING_BASE_URL, ZAI_STANDARD_BASE_URL):
            own = ""  # our variable: only z.ai's two addresses
        # A stored key goes to its own address first (Hermes); OpenRouter's does not.
        hermes_default = ZAI_STANDARD_BASE_URL if provider == "zai" else default_url
        ranked = pool_url if pool_url != hermes_default else ""
        first, second = (config_url, ranked) if provider == "openrouter" else (ranked, config_url)
        url = own or first or second or pool_url or env_url
        pinned = bool(url) and (provider == "zai" or url != default_url)
        url = url or default_url
        if _is_other_providers_address(url, provider):
            return None, (
                f"the address of provider {shown} belongs to another provider: "
                "check model.base_url"
            )
    elif named_in_config and _hermes_llm_call(name, home) is not None:
        stored = _pool_credentials(home).get(name)
        if stored and not stored.token:
            return None, (
                f"several sign-ins for provider {shown} and none is marked active: keep one "
                "(hermes auth remove), or give each a priority number in Hermes' auth.json"
            )
        url_var = _HERMES_URL_VARS.get(name, f"{name.upper().replace('-', '_')}_BASE_URL")
        env_url = var(url_var).rstrip("/")
        if config_url and env_url and env_url != config_url.rstrip("/"):
            return None, (
                f"provider {shown} has two addresses: model.base_url and {url_var} differ"
            )
        if len(_stored_addresses(home, name)) > 1:
            return None, f"the stored sign-ins of provider {shown} have different addresses"
        stored_url = stored.url.rstrip("/") if stored else ""
        if config_url and stored_url and config_url.rstrip("/") != stored_url:
            return None, (
                f"provider {shown} has two addresses: model.base_url and its stored sign-in differ"
            )
        # The user's own address, "" when Hermes' default is the one.
        own_call, api_key, url = name, "", config_url or stored_url
    else:
        return None, (
            f"TotalReclaw cannot use provider {shown} for extraction with this Hermes. Update "
            "Hermes, or set model.provider to one of: "
            f"{', '.join(sorted([*_HERMES_PROVIDER_KEY_MAP, 'custom']))}"
        )

    if not _readable(url):
        return None, f"the address of provider {shown} cannot be read"
    if provider == "custom" and not api_key:
        if not _on_this_machine(url):
            aside = _put_aside(home, name if name.startswith("custom:") else f"custom:{name}", shown)
            return None, aside or (
                f"no key for provider {shown} at an address that is not on this machine: set "
                + (f"providers.{shown}.api_key or key_env" if named else "model.api_key or CUSTOM_API_KEY")
            )
        api_key = _NO_KEY

    model = model or _resolve_hermes_model_from_runtime_env(provider, env)
    if not model and provider == "custom" and _on_this_machine(url):
        model = _only_local_model(url, api_key)
    if not model:
        return None, (
            f"no model for provider {shown}: set model.default in config.yaml "
            "(or a model env var, e.g. HERMES_MODEL)"
        )
    if own_call:
        if problem := _hermes_client_problem(own_call, model, url):
            if problem.startswith("no sign-in"):
                problem = _put_aside(home, own_call, shown) or problem
            return None, problem
        api_format = _HERMES_FORMAT
    else:
        url, api_format = _request_shape(provider, url, api_mode)
    logger.info(
        "TotalReclaw LLM config resolved from Hermes (provider=%s, model=%s)", shown, model
    )
    return LLMConfig(
        api_key=api_key, base_url=url, model=model, api_format=api_format,
        endpoint_pinned=pinned, hermes_provider=own_call, hermes_home=str(home) if own_call else "",
    ), ""


def read_hermes_llm_config() -> Optional[LLMConfig]:
    """The LLM config of the provider Hermes is set to, or ``None`` (no Hermes
    config, or it cannot be resolved; see :func:`llm_unavailable_reason`)."""
    install = _hermes_install()
    return _resolve_from_hermes(*install)[0] if install else None


def detect_llm_config(configured_model: Optional[str] = None) -> Optional[LLMConfig]:
    """The one place that decides provider, key and address, for every caller.

    With a Hermes config: only the provider it is set to
    (:func:`_resolve_from_hermes`). The environment is searched only when
    there is no Hermes config at all (the library used by itself).

    This is the CHAT config. The extraction model is derived from it by
    :func:`extraction_model_plan` (which honours
    ``TOTALRECLAW_EXTRACTION_MODEL`` and the user's setting).
    """
    install = _hermes_install()
    if install:
        config = _resolve_from_hermes(*install)[0]
        if config is not None and configured_model:
            config = _dc_replace(config, model=configured_model)
        return config

    openai_base_url = os.environ.get("OPENAI_BASE_URL")
    # Generic model-env vars, used as the last-resort fallback below when
    # no provider-specific ``{PROVIDER}_MODEL`` / ``HERMES_MODEL`` is set.
    env_model_generic = (
        os.environ.get("OPENAI_MODEL")
        or os.environ.get("ANTHROPIC_MODEL")
        or os.environ.get("LLM_MODEL")
        or os.environ.get("HERMES_MODEL")
    )

    for _provider, env_vars, default_base_url, api_format in PROVIDERS:
        for env_var in env_vars:
            api_key = os.environ.get(env_var)
            if api_key:
                # Provider-specific model vars (e.g. ``ZAI_MODEL``,
                # ``GROQ_MODEL``) take precedence over the generic ones so
                # Hermes 0.10.0 users with a single ``ZAI_MODEL=...`` in
                # ``.env`` resolve here without needing an extra
                # ``OPENAI_MODEL`` export. Fix for internal#97.
                env_model = _resolve_hermes_model_from_runtime_env(_provider, {}) or env_model_generic
                model = configured_model or env_model
                if not model:
                    # No model configured via env — skip this provider so
                    # we fall through to the Hermes-config fallback below.
                    # Previously logged a WARNING per provider, which was
                    # noisy when the user had keys for several providers
                    # but hadn't set OPENAI_MODEL. Debug-log instead.
                    logger.debug(
                        "detect_llm_config: %s API key found but no model "
                        "configured via env; continuing",
                        _provider,
                    )
                    continue

                # For OpenAI provider, respect OPENAI_BASE_URL
                endpoint_pinned = False
                if _provider == "openai" and openai_base_url:
                    resolved_base_url = openai_base_url.rstrip("/")
                elif _provider == "zai":
                    # Respect ZAI_BASE_URL / GLM_BASE_URL (rc.3; GLM_BASE_URL
                    # since 2.5.3rc4). Coding-plan users can leave both
                    # unset; PAYG users set one to https://api.z.ai/api/paas/v4.
                    resolved_base_url, endpoint_pinned = resolve_zai_base_url()
                else:
                    resolved_base_url = default_base_url

                logger.info(
                    "TotalReclaw LLM config resolved from env vars "
                    "(provider=%s, model=%s, base_url=%s)",
                    _provider, model, _shown_url(resolved_base_url),
                )
                return LLMConfig(
                    api_key=api_key,
                    base_url=resolved_base_url,
                    model=model,
                    api_format=api_format,
                    endpoint_pinned=endpoint_pinned,
                )

    logger.debug("detect_llm_config: no LLM config resolved from env")
    return None


def llm_unavailable_reason() -> str:
    """Why :func:`detect_llm_config` returns ``None``, and what to set. Never
    holds a key, an address or chat text."""
    install = _hermes_install()
    if install:
        return _resolve_from_hermes(*install)[1]
    return (
        "no Hermes config found, and no provider API key with a model in the "
        "environment (e.g. OPENAI_API_KEY and OPENAI_MODEL)"
    )


def validate_llm_config_at_load(
    context: str = "plugin-load",
) -> tuple[Optional[LLMConfig], Optional[str]]:
    """Resolve the LLM config once at plugin load and WARN if there is none
    (internal#97). Returns ``(config, None)`` or ``(None, reason)``."""
    config = detect_llm_config()
    if config is not None:
        logger.info("TotalReclaw [%s]: LLM config OK (model=%s).", context, config.model)
        return config, None
    reason = llm_unavailable_reason()
    logger.warning(
        "TotalReclaw [%s]: automatic memory extraction is DISABLED: %s. "
        "Explicit totalreclaw_remember / totalreclaw_recall still work.",
        context, reason,
    )
    return None, reason


# Retry/backoff settings for LLM calls — rc.3 lifts budget to 5 attempts
# with 2→4→8→16→32s backoff (total ~62s). Configurable via
# ``TOTALRECLAW_LLM_RETRY_BUDGET_MS`` env var (accepts ms for parity with
# the TypeScript plugin). 120s timeout per attempt stays.
_MAX_RETRIES = 5
_BACKOFF_DELAYS = [2.0, 4.0, 8.0, 16.0, 32.0]  # seconds between retries
_LLM_TIMEOUT = 120.0  # seconds (extraction prompts with long conversation text need this)


def _default_retry_budget_s() -> float:
    """Budget in seconds. Read lazily so tests can monkey-patch env.

    The lower bound is 1ms to allow tests to exercise the budget-short-circuit
    path quickly; in production the caller picks something in the 10s+ range
    via the env var (default 60s).
    """
    raw = os.environ.get("TOTALRECLAW_LLM_RETRY_BUDGET_MS", "").strip()
    if raw:
        try:
            return max(0.001, int(raw) / 1000.0)
        except ValueError:
            pass
    return 60.0


# Hard ceiling on a server-suggested Retry-After delay. zai / OpenAI / etc.
# occasionally return Retry-After values in the minutes (e.g. 300s for a
# daily-quota wall) — we don't want a single 429 to block a session for
# 5 minutes. If the suggested delay exceeds this, surface an outage so the
# caller can fall back to the heuristic extraction path immediately.
_RETRY_AFTER_CEILING_S = 60.0


def _parse_retry_after(response: "httpx.Response") -> Optional[float]:
    """Parse RFC 7231 ``Retry-After`` from an httpx response.

    Accepts the two standard formats: delta-seconds (e.g. ``"5"``) and an
    HTTP-date (e.g. ``"Fri, 30 Apr 2026 18:30:00 GMT"``). Returns the
    delay in seconds (always non-negative), or ``None`` when the header
    is missing, malformed, or specifies a past timestamp.

    Headers come from the upstream verbatim, so a buggy provider could
    send anything; the parser swallows ValueError and returns ``None``
    rather than raising — the caller falls back to the static backoff.
    """
    if response is None:
        return None
    raw = response.headers.get("retry-after") or response.headers.get("Retry-After")
    if not raw:
        return None
    raw = raw.strip()
    if not raw:
        return None

    try:
        secs = float(raw)
        return max(0.0, secs)
    except ValueError:
        pass

    try:
        from email.utils import parsedate_to_datetime
        import datetime as _dt
        target = parsedate_to_datetime(raw)
        if target.tzinfo is None:
            target = target.replace(tzinfo=_dt.timezone.utc)
        delta = (target - _dt.datetime.now(tz=_dt.timezone.utc)).total_seconds()
        return max(0.0, delta)
    except (TypeError, ValueError):
        return None


def _status_and_code(response: httpx.Response) -> str:
    """``HTTP <status>``, plus the error code or type from a JSON body. Never
    the body's text: a provider can quote the prompt, which holds memories."""
    summary = f"HTTP {response.status_code}"
    try:
        body = response.json()
        error = body.get("error", body)
        for key in ("code", "type"):
            value = str(error.get(key) or "")
            if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", value):
                return f"{summary} ({key} {value})"
    except Exception:  # noqa: BLE001 - not JSON, or not the usual shape
        pass
    return summary


class LLMUpstreamOutageError(RuntimeError):
    """Raised by :func:`chat_completion` when the extraction LLM upstream is
    unreachable after the full retry budget is exhausted.

    The extraction pipeline recognises this via ``except
    LLMUpstreamOutageError`` and can choose to queue the message batch for
    retry next turn, surface a one-time notification, or skip silently.
    Historically :func:`chat_completion` returned ``None`` on retry
    exhaustion; that conflated "transient outage" with "parseable empty
    response", so callers could not distinguish. The structured error
    preserves that information.

    Attributes
    ----------
    attempts : int
        Number of attempts made before giving up (1-based).
    last_status : Optional[int]
        HTTP status code from the last attempt, if the last error was an
        HTTP error. ``None`` for timeouts / connection failures.
    """

    def __init__(self, message: str, attempts: int, last_status: Optional[int] = None):
        super().__init__(message)
        self.attempts = attempts
        self.last_status = last_status


class LLMBalanceExhaustedError(RuntimeError):
    """Raised by :func:`chat_completion` with ``fail_fast_on_balance=True``
    when BOTH z.ai endpoints answer 429 / "Insufficient balance" (1113) for
    the model, or a pinned Standard endpoint does. Never raised for a pinned
    Coding endpoint, where 1113 is the plan's rate limit.

    For an extraction candidate that is not the last resort, this usually
    means the model is not included in the user's plan (e.g. glm-5.3-flash
    on a PAYG key with no balance), so the caller moves to the next
    candidate instead of spending the retry budget. z.ai also reports
    Coding-plan rate limits with 1113, which is why the caller treats it
    as a temporary skip, not a permanent one.
    """


#: Floor for ``max_tokens`` on Anthropic's Messages API (#917). Current Claude
#: models think before they answer and thinking counts toward the limit, so an
#: answer-sized limit can be used up before any text. A limit costs nothing when
#: it is not used; the smallest output limit of a current model is 64,000.
ANTHROPIC_MIN_MAX_TOKENS = 16_000


class LLMTruncatedError(RuntimeError):
    """The reply was cut off at a token limit: a failed call, not an empty answer."""

    def __init__(self, model: str, max_tokens: int, reason: str = "max_tokens"):
        super().__init__(
            f"LLM reply cut off at a token limit (reason={reason}, model={model}, max_tokens={max_tokens}); "
            "nothing was taken from it"
        )


def _ends_inside_json(content: Optional[str]) -> bool:
    """For a reply without a stop reason: it starts like JSON and ends inside it."""
    text = re.sub(r"^\s*```(?:json)?", "", content or "", flags=re.IGNORECASE).lstrip()
    if not text.startswith(("{", "[")):
        return False
    depth = 0
    in_string = escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "{[":
            depth += 1
        elif char in "}]":
            depth -= 1
            if depth == 0:
                return False
    return True


async def chat_completion(
    config: LLMConfig,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int = 2048,
    temperature: float = 0.0,
    *,
    fail_fast_on_balance: bool = False,
) -> Optional[str]:
    """Call LLM chat completion with retry/backoff.

    rc.3 — retry budget is 5 attempts with 2→4→8→16→32s backoff
    (total ~62s). Configurable via ``TOTALRECLAW_LLM_RETRY_BUDGET_MS``.
    On retry exhaustion raises :class:`LLMUpstreamOutageError` instead of
    returning ``None`` so the extraction pipeline can differentiate from
    a parseable-but-empty response.

    On a 429, the response's ``Retry-After`` header (delta-seconds OR
    HTTP-date) is honored when it exceeds the static backoff for the
    current attempt — capped at ``_RETRY_AFTER_CEILING_S``. A suggested
    delay above the ceiling is treated as an outage and surfaces
    ``LLMUpstreamOutageError`` immediately so the caller can fall back
    to the heuristic extraction path instead of pinning the session.

    zai-specific: when a 429 response carries the "Insufficient balance"
    signature AND the current base URL is one of the two known zai
    endpoints, flips to the other endpoint and retries ONCE (separate
    from the normal retry budget). Logs the flip at INFO.

    With ``fail_fast_on_balance=True`` (extraction candidates that have a
    fallback), "Insufficient balance" on both endpoints raises
    :class:`LLMBalanceExhaustedError` at once instead of backing off.

    Returns ``None`` only when the underlying API response parsed
    successfully but contained no text content (empty choice, etc.).

    Raises
    ------
    LLMUpstreamOutageError
        After all retries are exhausted on retryable errors (429 / timeout),
        or when a 429 ``Retry-After`` exceeds ``_RETRY_AFTER_CEILING_S``.
    LLMBalanceExhaustedError
        Only with ``fail_fast_on_balance=True``; see above.
    """
    # Make a mutable copy so the zai fallback branch can swap base_url
    # without mutating the caller's dataclass.
    active = _dc_replace(config)
    budget_s = _default_retry_budget_s()
    cumulative_delay_s = 0.0
    zai_fallback_attempted = False
    last_exc: Optional[Exception] = None
    last_status: Optional[int] = None

    attempt = 0
    while attempt < _MAX_RETRIES:
        attempt += 1
        try:
            if active.api_format == _HERMES_FORMAT:
                return await _call_hermes(active, system_prompt, user_prompt, max_tokens, temperature)
            elif active.api_format == "anthropic":
                return await _call_anthropic(active, system_prompt, user_prompt, max_tokens)
            else:
                # rc.24 F2: empty-content responses are surfaced with a
                # WARN inside ``_call_openai`` (not silent INFO). The
                # extraction-side fix is :func:`derive_extraction_config`
                # — it picks a same-provider cheap model proven to work
                # on the user's existing endpoint, so the empty-content
                # symptom is rare to begin with. We deliberately do NOT
                # auto-flip the zai endpoint on empty content because
                # the user's chosen endpoint reflects their plan + the
                # cheap-pick is endpoint-compatible by construction.
                return await _call_openai(active, system_prompt, user_prompt, max_tokens, temperature)
        except httpx.HTTPStatusError as e:
            last_exc = e
            last_status = e.response.status_code
            err_body = ""
            try:
                err_body = e.response.text or ""
            except Exception:
                err_body = ""
            err_str = _status_and_code(e.response)

            # A pinned Standard (PAYG) endpoint has no rate-limit meaning for
            # 1113: the model is just not covered by the balance. Let the
            # extraction walk move on instead of backing off.
            if (
                fail_fast_on_balance
                and config.endpoint_pinned
                and e.response.status_code == 429
                and is_zai_balance_error(err_body)
                and active.base_url.rstrip("/") == ZAI_STANDARD_BASE_URL
            ):
                raise LLMBalanceExhaustedError(
                    f"z.ai reports insufficient balance for {active.model} on the Standard endpoint"
                ) from e

            # ── zai "Insufficient balance" auto-fallback ──
            # Never for a pinned endpoint: the user chose it (a Coding-plan
            # user's 1113 is a rate limit, and Standard would bill them), so
            # the 429 is retried on the same endpoint below.
            if (
                not zai_fallback_attempted
                and not config.endpoint_pinned
                and e.response.status_code == 429
                and is_zai_balance_error(err_body)
            ):
                fallback = zai_fallback_base_url(active.base_url)
                if fallback:
                    zai_fallback_attempted = True
                    old_url = active.base_url
                    active.base_url = fallback
                    logger.info(
                        "zai endpoint auto-fallback: %s → %s due to "
                        '"Insufficient balance" response',
                        old_url, fallback,
                    )
                    # Retry immediately — this flip is "free" and does not
                    # consume the normal retry budget.
                    attempt -= 1
                    continue
            elif (
                zai_fallback_attempted
                and e.response.status_code == 429
                and is_zai_balance_error(err_body)
                and active.base_url != config.base_url
            ):
                if fail_fast_on_balance:
                    raise LLMBalanceExhaustedError(
                        f"z.ai reports insufficient balance for {active.model} "
                        "on both endpoints"
                    ) from e
                # The other endpoint has no balance either, so the first
                # "Insufficient balance" was the Coding plan's rate limit, which
                # z.ai reports with the same 1113 body. Go back to the user's
                # endpoint and back off like any other 429.
                logger.info(
                    "zai endpoint %s also reports no balance; returning to %s and backing off",
                    active.base_url, config.base_url,
                )
                active.base_url = config.base_url

            is_retryable = e.response.status_code in (429, 502, 503, 504)
            if not is_retryable:
                if _is_zai_base_url(active.base_url) and '"1301"' in err_body:
                    # z.ai's content filter refused the input or output. It is
                    # deterministic for this text, so retrying cannot help;
                    # say so plainly instead of a bare "HTTP 400".
                    logger.warning(
                        "z.ai content filter refused the request (code 1301, model=%s); "
                        "nothing is extracted from this window",
                        active.model,
                    )
                # Non-retryable HTTP error (400/401/403/404/etc.) — propagate
                # as-is so callers can distinguish config errors from outages.
                logger.warning(
                    "LLM call failed (non-retryable %s)", err_str,
                )
                raise

            # Retryable. Either schedule a backoff or surface the outage if
            # we've exhausted attempts / the retry budget.
            if attempt >= _MAX_RETRIES:
                raise LLMUpstreamOutageError(
                    f"LLM upstream outage (exhausted {_MAX_RETRIES} attempts): {err_str}",
                    attempts=attempt,
                    last_status=last_status,
                ) from e

            delay = _BACKOFF_DELAYS[min(attempt - 1, len(_BACKOFF_DELAYS) - 1)]
            # Honor server-suggested Retry-After on 429s when it's longer
            # than our static backoff. Most providers (zai, OpenAI, Anthropic,
            # OpenRouter) return Retry-After on rate-limit responses; ignoring
            # it means we hammer the wall and burn the retry budget on
            # guaranteed-to-fail attempts. Capped at _RETRY_AFTER_CEILING_S
            # so a daily-quota response (300s+) doesn't pin the session.
            if e.response.status_code == 429:
                retry_after = _parse_retry_after(e.response)
                if retry_after is not None and retry_after > delay:
                    if retry_after > _RETRY_AFTER_CEILING_S:
                        raise LLMUpstreamOutageError(
                            f"LLM upstream outage (Retry-After={retry_after:.0f}s exceeds ceiling {_RETRY_AFTER_CEILING_S:.0f}s): {err_str}",
                            attempts=attempt,
                            last_status=last_status,
                        ) from e
                    delay = retry_after
            if cumulative_delay_s + delay > budget_s:
                raise LLMUpstreamOutageError(
                    f"LLM upstream outage (budget {budget_s:.0f}s exhausted after {attempt} attempts): {err_str}",
                    attempts=attempt,
                    last_status=last_status,
                ) from e
            cumulative_delay_s += delay
            # Only log the FIRST retry at WARNING; subsequent retries at
            # DEBUG to avoid spamming long outages.
            if attempt == 1:
                logger.warning(
                    "LLM call failed (attempt %d/%d, retrying in %.0fs): %s",
                    attempt, _MAX_RETRIES, delay, err_str,
                )
            else:
                logger.debug(
                    "LLM retry (attempt %d/%d, wait %.0fs): %s",
                    attempt, _MAX_RETRIES, delay, err_str,
                )
            await _asyncio.sleep(delay)
            continue
        except httpx.TransportError as e:
            # Timeouts and other transport failures (dropped connection, DNS,
            # protocol error) are transient: retry them with backoff. Before
            # this, everything but a timeout fell to the catch-all below and
            # the extraction was dropped as an empty answer with no retry.
            last_exc = e
            kind = "timeout" if isinstance(e, httpx.TimeoutException) else type(e).__name__
            if attempt >= _MAX_RETRIES:
                raise LLMUpstreamOutageError(
                    f"LLM upstream outage ({'timeouts' if kind == 'timeout' else kind} on {_MAX_RETRIES} attempts)",
                    attempts=attempt,
                    last_status=None,
                ) from e

            delay = _BACKOFF_DELAYS[min(attempt - 1, len(_BACKOFF_DELAYS) - 1)]
            if cumulative_delay_s + delay > budget_s:
                raise LLMUpstreamOutageError(
                    f"LLM upstream outage (budget {budget_s:.0f}s exhausted after {attempt} attempts): {kind}",
                    attempts=attempt,
                    last_status=None,
                ) from e
            cumulative_delay_s += delay
            if attempt == 1:
                logger.warning(
                    "LLM call %s (attempt %d/%d, retrying in %.0fs)",
                    kind, attempt, _MAX_RETRIES, delay,
                )
            else:
                logger.debug(
                    "LLM retry after %s (attempt %d/%d, wait %.0fs)",
                    kind, attempt, _MAX_RETRIES, delay,
                )
            await _asyncio.sleep(delay)
            continue
        except LLMUpstreamOutageError:
            raise
        except LLMTruncatedError:
            # Not retried (the same request would be cut off again) and never
            # "no answer": callers must not treat it as an empty extraction.
            raise
        except Exception as e:
            logger.warning("LLM call failed: %s", type(e).__name__)
            return None

    # Fell through the loop with a retryable error on the final attempt —
    # surface structured outage.
    raise LLMUpstreamOutageError(
        f"LLM upstream outage (exhausted {_MAX_RETRIES} attempts): {type(last_exc).__name__}",
        attempts=_MAX_RETRIES,
        last_status=last_status,
    )


#: Error-body fragments meaning "this MODEL is not available to this key"
#: (OpenAI ``model_not_found``, "does not exist" / "unknown model" wording
#: across OpenAI-compatible providers, z.ai codes 1211 model does not
#: exist / 1220 no permission for the model / 1221 model taken offline).
#: Deliberately narrow: a malformed request, the content filter (1301) or
#: a quota error must not demote a model that works.
_MODEL_UNUSABLE_BODY_RE = re.compile(
    r"model_not_found|model not found|does not exist|unknown model|invalid model"
    r"|no such model|not a valid model|unsupported model|not have access"
    r'|"1211"|"1220"|"1221"',
    re.IGNORECASE,
)


def classify_model_unusable(status: int, body: str) -> Optional[str]:
    """Short reason when an HTTP error says the extraction MODEL is unusable
    (missing, not permitted), or ``None`` for errors that say nothing about
    the model (bad request, rate limit, outage). Rate limits and 5xx never
    reach here: :func:`chat_completion` retries them and raises
    :class:`LLMUpstreamOutageError`, which is never a reason to downgrade.
    """
    if status == 404:
        return "model not found (HTTP 404)"
    if status in (401, 403):
        return f"model not permitted (HTTP {status})"
    if status in (400, 422) and _MODEL_UNUSABLE_BODY_RE.search(body or ""):
        return f"model rejected (HTTP {status})"
    return None


def _log_extraction_fallback(model: str, next_model: str, base_url: str, reason: str) -> None:
    logger.info(
        "TotalReclaw extraction model %s unusable on %s (%s); falling back to %s",
        model, _shown_url(base_url), reason, next_model,
    )


async def complete_with_extraction_fallback(
    chat_config: LLMConfig,
    system_prompt: str,
    user_prompt: str,
    *,
    provider_hint: Optional[str] = None,
    completion: Any = None,
) -> tuple[Optional[str], LLMConfig]:
    """Run an extraction completion, walking the extraction candidates.

    Tries each usable candidate from :func:`extraction_model_plan` in
    order (same key, same endpoint as the chat config) and returns
    ``(response, config_that_answered)``. Moves to the next candidate when
    the current one is unusable:

    * HTTP 404, 401/403, or a 400/422 naming the model as unknown / not
      permitted: skipped for the rest of the process;
    * z.ai "Insufficient balance" (1113) on both endpoints, or
      :data:`_EMPTY_STREAK_LIMIT` empty answers in a row: skipped for
      :data:`_SOFT_FALLBACK_COOLDOWN_S`, then tried again;
    * a single empty answer: the next candidate is tried for this call only
      (the #376 recovery), without skipping the model.

    Transient failures (timeouts, 5xx, ordinary rate limits) propagate
    from :func:`chat_completion` unchanged and never downgrade anything.
    The last candidate is the chat model; its errors propagate as-is.

    ``completion`` defaults to :func:`chat_completion`; callers pass their
    own module-level reference so tests can patch it there.
    """
    call = completion or chat_completion
    base_url = chat_config.base_url
    provider = (provider_hint or _infer_provider_from_base_url(base_url)).lower()
    plan = extraction_model_plan(provider, chat_config.model, base_url)
    candidates = usable_extraction_candidates(plan, base_url)

    config = chat_config
    for i, model in enumerate(candidates):
        config = _dc_replace(chat_config, model=model)
        next_model = candidates[i + 1] if i + 1 < len(candidates) else None
        kwargs: dict[str, Any] = {}
        if next_model is not None and _is_zai_base_url(base_url):
            kwargs["fail_fast_on_balance"] = True
        try:
            response = await call(config, system_prompt, user_prompt, **kwargs)
        except LLMBalanceExhaustedError:
            if next_model is None:  # pragma: no cover — only raised when asked
                raise
            _mark_unusable(base_url, model, soft=True)
            _log_extraction_fallback(model, next_model, base_url, "insufficient balance (z.ai 1113)")
            continue
        except httpx.HTTPStatusError as e:
            try:
                body = e.response.text or ""
            except Exception:
                body = ""
            reason = classify_model_unusable(e.response.status_code, body)
            if reason is None or next_model is None:
                raise
            _mark_unusable(base_url, model, soft=False)
            _log_extraction_fallback(model, next_model, base_url, reason)
            continue

        key = _fallback_key(base_url, model)
        if response:
            _EMPTY_STREAKS.pop(key, None)
            if _LAST_ANNOUNCED_EXTRACTION_MODEL != [key]:
                _LAST_ANNOUNCED_EXTRACTION_MODEL[:] = [key]
                logger.info(
                    "TotalReclaw extraction LLM: provider=%s chat_model=%s -> "
                    "extraction_model=%s (source=%s, base_url=%s)",
                    provider or "unknown", chat_config.model, model,
                    plan.source if model == plan.candidates[0] else "fallback",
                    _shown_url(base_url),
                )
            return response, config
        if next_model is None:
            return response, config
        streak = _EMPTY_STREAKS.get(key, 0) + 1
        if streak >= _EMPTY_STREAK_LIMIT:
            _EMPTY_STREAKS.pop(key, None)
            _mark_unusable(base_url, model, soft=True)
            _log_extraction_fallback(
                model, next_model, base_url, f"empty response {streak} times in a row"
            )
        else:
            _EMPTY_STREAKS[key] = streak
            logger.info(
                "TotalReclaw extraction model %s returned empty content; "
                "retrying this turn with %s",
                model, next_model,
            )
    return None, config


#: Providers that return a base_url containing one of these substrings
#: are known to honour ``response_format: {"type": "json_object"}`` and
#: BENEFIT from it for structured-output prompts (extraction, compaction,
#: comparative re-rank). Z.AI / GLM in particular is observed to return
#: empty content on the merged-extraction prompt without it (F2 in QA
#: report ``QA-hermes-RC-2.3.1-rc.23-20260426.md``). OpenAI also supports
#: it but the prompt already guides JSON output reliably; sending the hint
#: doesn't hurt.
#:
#: Match logic is a substring check on ``LLMConfig.base_url`` rather than
#: a provider-name table because ``base_url`` is the only field we have
#: at call time once the config is built.
_JSON_OBJECT_PROVIDER_HINTS: tuple[str, ...] = (
    "z.ai",                  # both /coding/paas/v4 and /paas/v4 endpoints
    "api.openai.com",
    "groq.com",
    "openrouter.ai",
    "deepseek.com",
    "mistral.ai",
    "x.ai",
    "together.xyz",
)


def _is_claude_via_openai_format(model: str) -> bool:
    """Claude behind an OpenAI-format API such as OpenRouter, recognised by
    "claude" anywhere in the model name: it thinks, rejects ``temperature`` and
    needs the higher limit (#917)."""
    return "claude" in model.lower()


def _rejects_temperature(model: str) -> bool:
    """OpenAI-format models that answer 400 to a ``temperature``.

    Claude behind OpenRouter (#917) and OpenAI reasoning
    models (``o*``, ``gpt-5*``, unprefixed or ``openai/``), the same rule as
    the TypeScript clients.
    """
    if _is_claude_via_openai_format(model):
        return True
    vendor, _, name = model.lower().rpartition("/")
    return vendor in ("", "openai") and re.match(r"o\d|gpt-5", name) is not None


def _supports_json_object_response_format(base_url: str) -> bool:
    """Return True if this provider should be sent
    ``response_format: {"type": "json_object"}`` on extraction calls.

    Conservative match: substring match on the base URL. Adding new
    providers is safe — incorrect inclusion only makes the API ignore
    the field on providers that don't support it (OpenAI-spec-compatible
    providers either honour the field or drop it silently).
    """
    if not base_url:
        return False
    lower = base_url.lower()
    return any(hint in lower for hint in _JSON_OBJECT_PROVIDER_HINTS)


#: z.ai models that refuse ``thinking: {"type": "disabled"}`` (400, code 1210:
#: "This model always engages in thinking and cannot be disabled"), learned at
#: runtime so only the first call per process pays the rejected round-trip
#: (GLM 5.3 Flash is the first such model).
_ZAI_ALWAYS_THINKING_MODELS: set[str] = set()

#: Completion budget floor for always-thinking models: their reasoning tokens
#: count against ``max_completion_tokens``, so the extraction-sized budget
#: would let the reasoning pass crowd out the answer.
_ALWAYS_THINKING_MIN_TOKENS = 8192


def _is_zai_thinking_rejected(resp: httpx.Response) -> bool:
    """True for z.ai's 400/1210 answer to a request that disabled thinking."""
    if resp.status_code != 400:
        return False
    text = resp.text or ""
    return "1210" in text and "thinking" in text.lower()


def _is_zai_base_url(base_url: str) -> bool:
    """Return True for either z.ai endpoint (Coding ``/coding/paas/v4`` or
    Standard ``/paas/v4``).

    Used to gate the ``thinking: {"type": "disabled"}`` request body field
    (see :func:`_call_openai`). z.ai's GLM models default to a server-side
    *thinking* mode that spends generation budget emitting chain-of-thought
    into ``message.reasoning_content``. For cheap, structured extraction
    calls that reasoning budget is pure waste — disabling it is an
    efficiency win (faster, fewer completion tokens) and reduces the chance
    of a content/``reasoning_content`` split. (NB: thinking mode is NOT the
    root cause of #376 — at a realistic token budget GLM populates
    ``content`` with thinking on or off; the #376 empties were
    environmental/quota. See the empty-content recovery + diag below.)
    """
    if not base_url:
        return False
    return "z.ai" in base_url.lower()


def _hermes_error(error: Exception, provider: str) -> Exception:
    """An error from Hermes' call as one of ours, with no text from it.

    Its message can hold a response body, a key or chat text, so only the
    type name and the HTTP status are used.
    """
    kind = type(error).__name__
    status = getattr(error, "status_code", None)
    if isinstance(status, int) and 400 <= status <= 599:
        request = httpx.Request("POST", "http://hermes.invalid")
        # Only the fact that the model is unknown is kept, for the walk to
        # the next extraction model.
        # The next model, or "about the account": never a refused text (#1098).
        from .extraction import _ACCOUNT_ERROR

        body = "model_not_found" if _MODEL_UNUSABLE_BODY_RE.search(str(error)) else ""
        if _ACCOUNT_ERROR.search(str(error)):
            body = f"{body} billing".strip()
        return httpx.HTTPStatusError(
            f"Hermes model call failed (HTTP {status})",
            request=request,
            response=httpx.Response(status, text=body, request=request),
        )
    if isinstance(error, (TimeoutError, _asyncio.TimeoutError)) or "Timeout" in kind:
        return httpx.ReadTimeout("Hermes model call timed out")
    if isinstance(error, ConnectionError) or "Connection" in kind:
        return httpx.ConnectError("Hermes model call could not connect")
    shown = re.sub(r"[^A-Za-z0-9_.:-]", "?", provider)[:64]
    logger.warning("Hermes model call for provider %s failed (%s)", shown, kind)
    return LLMUpstreamOutageError(
        f"Hermes model call for provider {shown} failed ({kind})", attempts=1
    )


async def _call_hermes(
    config: LLMConfig,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int,
    temperature: float,
) -> Optional[str]:
    """One completion through Hermes, for a provider it can call and we cannot.

    Same time limit, cut-off and empty-answer rules as our own calls.
    """
    provider = config.hermes_provider
    call = _hermes_llm_call(provider, Path(config.hermes_home))
    if call is None:
        raise LLMUpstreamOutageError("Hermes' model call is not available", attempts=1)
    own_url = config.base_url or None  # the address of the user's config, or no call
    if problem := _hermes_client_problem(provider, config.model, config.base_url):
        raise LLMUpstreamOutageError(problem, attempts=1)
    scoped = importlib.import_module("agent.auxiliary_client").scoped_runtime_main

    async def one(**kwargs: Any) -> Any:
        # No other provider after an error: "auto" has no main model to fall back to.
        with scoped({"provider": "auto", "model": "auto"}):
            return await call(**kwargs)
    claude = _is_claude_via_openai_format(config.model)
    limit = max(max_tokens, ANTHROPIC_MIN_MAX_TOKENS) if claude else max_tokens

    async def ask(tokens: int) -> tuple[Optional[str], Optional[str]]:
        try:
            reply = await _asyncio.wait_for(
                one(
                    provider=provider,
                    base_url=own_url,
                    model=config.model,
                    messages=[
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    temperature=None if _rejects_temperature(config.model) else temperature,
                    max_tokens=tokens,
                    timeout=_LLM_TIMEOUT,
                ),
                _LLM_TIMEOUT,
            )
            if not getattr(reply, "choices", None):
                _HERMES_EMPTY_REPLIES[provider] = _HERMES_EMPTY_REPLIES.get(provider, 0) + 1
                raise LLMUpstreamOutageError("Hermes returned a reply with no answer", attempts=1)
            _HERMES_EMPTY_REPLIES.pop(provider, None)
            choice = reply.choices[0]
            content = choice.message.content or getattr(choice.message, "reasoning_content", None)
            reason = getattr(choice, "finish_reason", None)
        except LLMUpstreamOutageError:
            raise
        except Exception as e:
            raise _hermes_error(e, provider) from None
        return (content if isinstance(content, str) else None), reason

    def cut_off(content: Optional[str], reason: Optional[str]) -> bool:
        if reason in ("length", "max_tokens", "model_context_window_exceeded"):
            return claude or bool(content)
        # Hermes reports "stop" when the provider gave no reason.
        return _ends_inside_json(content)

    content, reason = await ask(limit)
    if cut_off(content, reason):
        limit *= 2
        try:
            second = await ask(limit)
            if not cut_off(*second):
                content, reason = second
        except (httpx.HTTPError, LLMUpstreamOutageError):
            pass  # refused or unreachable: the reply stays cut off
    if cut_off(content, reason):
        error = LLMTruncatedError(config.model, limit, "length")
        logger.warning("%s", error)
        raise error
    if not content:
        logger.warning("LLM returned empty content through Hermes (model=%s)", config.model)
        return None
    return content


async def _call_openai(
    config: LLMConfig,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int,
    temperature: float,
) -> Optional[str]:
    """OpenAI-spec chat-completions call.

    F2 fix (rc.24, ref ``QA-hermes-RC-2.3.1-rc.23-20260426.md``):

    1. For known structured-output-aware providers (zai/GLM, OpenAI,
       Groq, DeepSeek, OpenRouter, Mistral, x.ai, Together) we now send
       ``response_format: {"type": "json_object"}``. GLM-5.1 in
       particular returned EMPTY content for the merged-extraction
       prompt without this hint — no error, just an empty
       ``message.content`` — which broke auto-extraction silently in
       rc.23 QA. Sending the hint flips it to deterministic JSON
       output. Providers that ignore the field are unaffected.

    2. When the response parses successfully but ``message.content`` is
       empty / missing, we now WARN with the request payload size,
       model, and the OpenAI ``finish_reason`` so an empty extraction
       call is loud at the source. Previously this surfaced as the
       single line ``extract_facts_llm: chat_completion returned
       None/empty`` at INFO level, which gave operators no way to
       tell whether the model returned junk, hit a content filter, or
       OOM'd a context window.
    """
    body: dict[str, Any] = {
        "model": config.model,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        "temperature": temperature,
        "max_completion_tokens": max_tokens,
    }
    if _rejects_temperature(config.model):
        del body["temperature"]
    claude = _is_claude_via_openai_format(config.model)
    if claude:
        body["max_completion_tokens"] = max(max_tokens, ANTHROPIC_MIN_MAX_TOKENS)
    if _supports_json_object_response_format(config.base_url):
        # Hint to the provider that we want valid JSON. Combined with
        # the system prompt's "Return JSON ..." instruction, this is
        # what flips zai/GLM from empty-content responses to structured
        # output. See F2 in the rc.23 QA report.
        body["response_format"] = {"type": "json_object"}
        # OpenAI (and OpenRouter routing to it) reject json_object mode
        # with a 400 unless the word "json" appears in the messages. The
        # shared extraction / compaction prompts never say it, so guarantee
        # it here (internal#590). No-op when a message already mentions it.
        if not any(
            "json" in str(m.get("content", "")).lower() for m in body["messages"]
        ):
            body["messages"][0]["content"] = (
                f"{system_prompt}\n\nRespond with a JSON object."
            )
    if _is_zai_base_url(config.base_url):
        # EFFICIENCY: z.ai's GLM-4.5-series-and-up models (including the
        # cheap extraction workhorse ``glm-4.5-flash``) default to
        # ``thinking: {"type": "enabled"}``. With thinking on, the model
        # spends generation budget emitting chain-of-thought into
        # ``message.reasoning_content`` before answering. For our cheap,
        # JSON-shaped extraction prompts that reasoning pass adds latency
        # and burns completion tokens for no quality gain.
        #
        # Sending ``thinking: {"type": "disabled"}`` tells GLM to answer
        # directly in ``content``. z.ai's documented parameter (default
        # "enabled"; allowed "enabled"/"disabled"); applies to GLM-4.5
        # series and higher and is a no-op on providers that ignore it.
        # SAME provider, SAME endpoint, SAME key — only the request body
        # changes. We deliberately do NOT flip the endpoint (the
        # Coding-plan key is endpoint-scoped; flipping 401s).
        #
        # NOTE: this is NOT the #376 fix. At a realistic max_tokens budget
        # GLM populates ``content`` regardless of thinking mode; the #376
        # QA empties were instant 200-empty responses (quota/throttle,
        # ~14ms), not thinking-mode content/reasoning splits. Disabling
        # thinking is an efficiency + hardening measure that ALSO removes
        # one possible empty-content path; the real #376 fix (detect
        # quota-exhausted instant-empty → surface an actionable error) is
        # tracked separately. The recovery + rich diag below cover any
        # residual empty-content case.
        #
        # Models that always think (GLM 5.3 Flash) reject the field with
        # 400/1210; for those we send the server default instead.
        if config.model in _ZAI_ALWAYS_THINKING_MODELS:
            body["max_completion_tokens"] = max(max_tokens, _ALWAYS_THINKING_MIN_TOKENS)
        else:
            body["thinking"] = {"type": "disabled"}

    async with httpx.AsyncClient(timeout=_LLM_TIMEOUT) as client:
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {config.api_key}",
        }
        resp = await client.post(f"{config.base_url}/chat/completions", headers=headers, json=body)
        if "thinking" in body and _is_zai_thinking_rejected(resp):
            # The model cannot turn thinking off. Retry once with the
            # server default and remember the model for later calls.
            _ZAI_ALWAYS_THINKING_MODELS.add(config.model)
            logger.info(
                "z.ai model %s cannot disable thinking; retrying with the server default",
                config.model,
            )
            del body["thinking"]
            body["max_completion_tokens"] = max(max_tokens, _ALWAYS_THINKING_MIN_TOKENS)
            resp = await client.post(f"{config.base_url}/chat/completions", headers=headers, json=body)
        # OpenRouter holds credit for the whole limit and answers 402 when the
        # balance cannot cover it. Ask once more with the caller's own limit, so
        # an account that worked before still does (#917).
        if resp.status_code == 402 and claude and body["max_completion_tokens"] != max_tokens:
            logger.info(
                "HTTP 402 with max_completion_tokens=%d (model=%s); retrying with %d",
                body["max_completion_tokens"], config.model, max_tokens,
            )
            body["max_completion_tokens"] = max_tokens
            resp = await client.post(f"{config.base_url}/chat/completions", headers=headers, json=body)
        resp.raise_for_status()
        data = resp.json()
        choice = (data.get("choices") or [{}])[0]

        def cut_off(reply_choice: dict) -> bool:
            content = (reply_choice.get("message") or {}).get("content")
            finish = reply_choice.get("finish_reason")
            if not finish:
                return isinstance(content, str) and _ends_inside_json(content)
            # An empty "length" reply of another model stays an empty answer:
            # the extraction walk then tries its next model (#376).
            return finish == "length" and (claude or bool(content))

        if cut_off(choice):
            # Never the same request again: once with twice the limit (#917).
            body["max_completion_tokens"] *= 2
            try:
                retry = await client.post(f"{config.base_url}/chat/completions", headers=headers, json=body)
                retry.raise_for_status()
                second = (retry.json().get("choices") or [{}])[0]
                # Only an answer with a stop reason, or a whole one, replaces
                # the cut-off one.
                content = (second.get("message") or {}).get("content")
                if second.get("finish_reason") or (content and not cut_off(second)):
                    choice = second
                    data = retry.json()
            except (httpx.HTTPError, ValueError):
                pass  # refused or unreachable: the reply stays cut off
        if cut_off(choice):
            error = LLMTruncatedError(config.model, body["max_completion_tokens"], "length")
            logger.warning("%s", error)
            raise error
        message = choice.get("message", {}) or {}
        content = message.get("content")
        if not content:
            # OBSERVABILITY + HARDENING: GLM (and some other reasoning
            # models, e.g. Gemma on OpenAI-compat endpoints) can leave
            # ``content`` empty while placing the actual answer in
            # ``reasoning_content`` when thinking mode is active. We send
            # ``thinking: {"type": "disabled"}`` for z.ai above so this
            # path should not trigger there, but if a provider/version
            # ignores that flag we recover the payload here instead of
            # silently dropping the extraction turn. The extraction parser
            # already strips ``<think>`` wrappers and bracket-scans for the
            # JSON body, so a reasoning_content blob that wraps the JSON
            # parses cleanly. (Recovery is a safety net, not the #376 fix —
            # #376's empties were truly empty, no reasoning_content to
            # recover; those fall through to the rich diag below.)
            reasoning = message.get("reasoning_content")
            if isinstance(reasoning, str) and reasoning.strip():
                logger.warning(
                    "LLM returned empty content but non-empty "
                    "reasoning_content (provider=%s, model=%s, "
                    "reasoning_chars=%d) — recovering from reasoning_content. "
                    "If this recurs on z.ai, ensure the request is not "
                    "overriding thinking back to enabled.",
                    _shown_url(config.base_url),
                    config.model,
                    len(reasoning),
                )
                return reasoning
            # Truly empty (no content AND no reasoning_content to recover).
            # Surface the FULL response shape at WARN so the cause is
            # diagnosable on the next run without DEBUG (#318): raw HTTP
            # status + rate-limit/quota headers + a body snippet, on top of
            # finish_reason/usage/message-keys. This is what distinguishes an
            # exhausted/throttled key (instant 200-empty, rl headers) from a
            # token-budget or formatting issue (finish_reason=length, usage).
            rl_headers = {
                k: v for k, v in resp.headers.items()
                if any(t in k.lower() for t in ("ratelimit", "quota", "x-request-id", "retry-after"))
            }
            logger.warning(
                "LLM returned empty content (provider=%s, model=%s, "
                "http_status=%s, system_chars=%d, user_chars=%d, finish_reason=%s, "
                "usage=%s, json_response_format=%s, message_keys=%s, "
                "reasoning_content_present=%s, reasoning_content_chars=%d, "
                "rl_headers=%s)",
                _shown_url(config.base_url),
                config.model,
                resp.status_code,
                len(system_prompt or ""),
                len(user_prompt or ""),
                choice.get("finish_reason"),
                data.get("usage"),
                "response_format" in body,
                sorted(message.keys()),
                reasoning is not None,
                len(reasoning or ""),
                rl_headers,
            )
        return content


async def _call_anthropic(
    config: LLMConfig,
    system_prompt: str,
    user_prompt: str,
    max_tokens: int,
) -> Optional[str]:
    # No ``temperature`` and no ``thinking``: current Claude models answer 400
    # to some values of each, and no value works on every model (#917).
    limit = max(max_tokens, ANTHROPIC_MIN_MAX_TOKENS)
    async with httpx.AsyncClient(timeout=_LLM_TIMEOUT) as client:
        body = {
            "model": config.model,
            "max_tokens": limit,
            "system": system_prompt,
            "messages": [{"role": "user", "content": user_prompt}],
        }

        async def post() -> httpx.Response:
            return await client.post(
                f"{config.base_url}/messages",
                headers={
                    "Content-Type": "application/json",
                    "x-api-key": config.api_key,
                    "anthropic-version": "2023-06-01",
                },
                json=body,
            )

        resp = await post()
        # Claude 3.x and some compatible hosts cap output below the floor and
        # answer 400. Ask once more with the caller's own limit (#917).
        if resp.status_code == 400 and body["max_tokens"] != max_tokens and "max_tokens" in resp.text:
            body = {**body, "max_tokens": max_tokens}
            resp = await post()
        resp.raise_for_status()
        data = resp.json()
        def text_of(reply: dict) -> Optional[str]:
            for block in reply.get("content", []):
                if block.get("type") == "text":
                    return block.get("text")
            return None

        def cut_off(reply: dict) -> bool:
            reason = reply.get("stop_reason")
            return reason == "max_tokens" if reason else _ends_inside_json(text_of(reply))

        if cut_off(data):
            # Never the same request again: once with twice the limit. A model
            # that refuses that leaves the reply cut off (#917).
            body = {**body, "max_tokens": body["max_tokens"] * 2}
            try:
                retry = await post()
                retry.raise_for_status()
                second = retry.json()
                if second.get("stop_reason") or (text_of(second) and not cut_off(second)):
                    data = second
            except (httpx.HTTPError, ValueError):
                pass
        stop = data.get("stop_reason")
        if cut_off(data) or stop == "model_context_window_exceeded":
            error = LLMTruncatedError(config.model, body["max_tokens"], stop or "no stop reason")
            logger.warning("%s", error)
            raise error
        if stop == "refusal":
            logger.warning("LLM reply ended with stop_reason=refusal")
        for block in data.get("content", []):
            if block.get("type") == "text":
                return block.get("text")
        return None
