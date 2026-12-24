"""
Generic agent state management for TotalReclaw.

Framework-agnostic state class that manages the TotalReclaw client lifecycle,
turn counting, message buffering, billing cache, and extraction configuration.

Used directly by custom agents, or wrapped by framework-specific adapters
(Hermes, LangChain, CrewAI, etc.).
"""
from __future__ import annotations

import functools
import json
import logging
import os
import stat
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from ._text import MAX_CONVERSATION_CHARS
from ..chat_groups import screen
from ..relay import ReadBlockState
from totalreclaw.phrase_account import (
    DAMAGED_BUNDLE_MESSAGE,
    INVALID_PHRASE_MESSAGE,
    RefusedPhrase,
    phrase_problem,
    phrase_status,
)

logger = logging.getLogger(__name__)

DEFAULT_EXTRACTION_INTERVAL = 3
DEFAULT_MAX_FACTS = 15
DEFAULT_MIN_IMPORTANCE = 6
DEFAULT_RECALL_TOP_K = 16
DEFAULT_MAX_CANDIDATE_POOL = 250
# Upper bound on a relay-served candidate pool. The relay serves 2000, which
# Hermes has never used; the cap keeps today's 250 until a large-vault
# measurement (internal tracker #696). Env overrides are not capped.
MAX_SERVER_CANDIDATE_POOL = 250
BILLING_CACHE_TTL = 7200  # 2 hours
STORE_DEDUP_THRESHOLD = 0.85  # Cosine similarity threshold for near-duplicate detection


# v1 env var cleanup — warn once if any removed env var is still set.
# See docs/guides/env-vars-reference.md for the canonical list.
#
# NOTE: ``TOTALRECLAW_SESSION_ID`` was in this list in v2.0.1 and silently
# rejected with a cryptic warning, which broke Axiom log tracing — QA
# skill and internal docs rely on it (see
# docs/notes/QA-V1CLEAN-VPS-20260418.md Bug #1). Restored in v2.0.2: the
# RelayClient now reads it (or the equivalent constructor arg) and
# forwards it to the relay as ``X-TotalReclaw-Session`` on every request.
#
# ``TOTALRECLAW_EXTRACTION_MODEL`` was listed here by mistake through
# 2.5.3rc3 (#609 / #612): it has always been honoured as the operator
# override in ``llm_client.extraction_model_plan``. Do not re-add it.
_REMOVED_ENV_VARS = (
    "TOTALRECLAW_CHAIN_ID",
    "TOTALRECLAW_EMBEDDING_MODEL",
    "TOTALRECLAW_STORE_DEDUP",
    "TOTALRECLAW_LLM_MODEL",
    "TOTALRECLAW_TAXONOMY_VERSION",
    "TOTALRECLAW_CLAIM_FORMAT",
    "TOTALRECLAW_DIGEST_MODE",
)

_warned_removed_env_vars = False


def _warn_removed_env_vars_once() -> None:
    global _warned_removed_env_vars
    if _warned_removed_env_vars:
        return
    _warned_removed_env_vars = True
    set_vars = [name for name in _REMOVED_ENV_VARS if os.environ.get(name) is not None]
    if set_vars:
        logger.warning(
            "TotalReclaw: ignoring removed env var(s): %s. "
            "See docs/guides/env-vars-reference.md for the v1 env var surface.",
            ", ".join(set_vars),
        )


_warn_removed_env_vars_once()


# ---------------------------------------------------------------------------
# Bug #7 (Wave 2a, 2026-04-20) — credentials.json key parity.
#
# Plugin 3.2.0 writes ``{"mnemonic": "..."}`` at
# ``~/.totalreclaw/credentials.json``. Python pre-2.2.2 wrote
# ``{"recovery_phrase": "..."}``. Both claim to use the same canonical
# path — so a Hermes user couldn't open OpenClaw with the same vault,
# and vice versa. We now accept BOTH keys on read and emit the canonical
# ``mnemonic`` key on write (matching plugin + MCP). See
# ``docs/specs/totalreclaw/flows/01-identity-setup.md`` for the schema
# addendum.
# ---------------------------------------------------------------------------


def _uuid7() -> str:
    """Generate a UUIDv7 (RFC 9562) — 48-bit ms timestamp + random tail.

    Time-ordered + k-sortable. Stdlib ``uuid.uuid7`` lands in CPython
    3.14; this package's floor is 3.11, so the implementation is
    inlined here. Format: ``xxxxxxxx-xxxx-7xxx-Yxxx-xxxxxxxxxxxx`` with
    version nibble ``7`` and variant nibble in ``{8,9,a,b}``.
    """
    ts_ms = int(time.time() * 1000) & 0xFFFFFFFFFFFF
    rand_a = int.from_bytes(os.urandom(2), "big") & 0x0FFF
    rand_b = int.from_bytes(os.urandom(8), "big") & 0x3FFFFFFFFFFFFFFF
    val = (
        (ts_ms << 80)
        | (0x7 << 76)
        | (rand_a << 64)
        | (0b10 << 62)
        | rand_b
    )
    h = f"{val:032x}"
    return f"{h[0:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:32]}"


# Fixed namespace for deriving a STABLE per-conversation session id from a host
# identifier (e.g. a Hermes session_id / Telegram chat id). Same host id → same
# UUID for the life of the process, so a conversation's memories share one key.
_SESSION_NAMESPACE = uuid.UUID("b7f3c2a4-0e5d-4a6b-9c1f-2d3e4f5a6b7c")


def _session_id_from_host(external_id: str) -> str:
    """Derive a deterministic UUIDv5 session id from a host-provided id.

    Used so that when the agent host distinguishes conversations (passes a
    distinct id per chat/topic), TotalReclaw inherits that boundary instead of
    minting one global id per process. Deterministic: the same conversation id
    always maps to the same session key.
    """
    return str(uuid.uuid5(_SESSION_NAMESPACE, external_id))


def _session_idle_seconds() -> int:
    """Idle gap (seconds) after which a new turn rolls into a fresh session.

    ``TOTALRECLAW_SESSION_IDLE_MINUTES`` (default 60). ``0`` disables rollover.
    A long silence almost always means a new conversation/topic — rolling keeps
    unrelated bursts from interleaving into one session Crystal when the host
    doesn't distinguish parallel conversations for us.
    """
    raw = os.environ.get("TOTALRECLAW_SESSION_IDLE_MINUTES")
    if raw is None:
        return 60 * 60
    try:
        minutes = int(raw)
    except (TypeError, ValueError):
        return 60 * 60
    return max(0, minutes) * 60


def _normalize_for_dedup(text: str) -> str:
    """Normalize a message for substring-comparison dedup.

    Lowercases, strips punctuation, collapses whitespace. Output is
    suitable for the F7 manual-vs-auto-extract suppression check —
    NOT for embedding-based semantic similarity, which lives in
    storage-layer dedup. This is a cheap pre-filter at the tool-
    handler boundary.
    """
    import re
    if not text:
        return ""
    # Lowercase + strip leading/trailing whitespace.
    t = text.lower().strip()
    # Drop punctuation. Keep alphanumerics + spaces.
    t = re.sub(r"[^\w\s]", " ", t)
    # Collapse runs of whitespace to single spaces.
    t = re.sub(r"\s+", " ", t).strip()
    return t


# Sentinel key for the implicit "default" conversation slot — the live state a
# host uses when it never supplies a per-conversation id (legacy single-session
# behavior). A NUL prefix keeps it disjoint from any real host session id.
_DEFAULT_SLOT_KEY = "\x00default"

# The per-conversation slot = the live AgentState fields that belong to ONE
# conversation. Everything else (client, billing cache, config, quota) is
# process-global and shared across conversations.
_SLOT_FIELDS = (
    "_messages",
    "_last_processed_idx",
    "_turn_count",
    "_session_id",
    "_session_id_from_host",
    "_last_activity",
    "_last_turn_at",
    "_pending_extract_buffer",
    "_explicit_saves",
    "_extraction_deferred",
    "_extraction_outage_streak",
    "_extraction_cut_off_streak",
    "_extraction_worked",
)

# Fields added after the slot layout shipped: a slot captured without them
# restores to these defaults instead of raising KeyError.
_SLOT_DEFAULTS = {"_explicit_saves": [], "_extraction_deferred": False, "_extraction_outage_streak": 0,
                  "_extraction_cut_off_streak": 0, "_last_turn_at": 0.0, "_extraction_worked": None}


# What one extraction run notes for its caller. Two runs can go on at once, so
# each copy of a chat has its own (``_ChatCopy``).
_RUN_FIELDS = {
    "_extraction_requeued": False, "_requeue_in_memory": False, "_requeue_crystal": False,
    "_extraction_llm_cut_off": False, "_extraction_drain": False, "_extraction_give_back": None,
    "_extraction_answered": False, "_extraction_countable": False, "_extraction_refused": None,
    "_extraction_works": None, "_extraction_late_dropped": False,
}


def _locked(method):
    """Hold the lock of the chats for a short piece of bookkeeping. Never for a
    model call, a network call or a file."""
    @functools.wraps(method)
    def run(self, *args, **kwargs):
        with self._chat_lock:
            return method(self, *args, **kwargs)
    return run


def _quiet_seconds(last_activity: float, last_turn_at: float) -> float:
    """Seconds since the last turn. ``time.monotonic()`` stops while the machine
    sleeps, so the wall clock counts too when it shows a longer silence."""
    quiet = time.monotonic() - last_activity
    return max(quiet, time.time() - last_turn_at) if last_turn_at > 0 else quiet


# The drain worker pushes notices from its own thread (#835 review); one
# process-wide lock covers the quota-warning read-modify-write of every state.
_QUOTA_LOCK = threading.Lock()


def _bytes_of_credentials_file() -> Optional[bytes]:
    from totalreclaw.credential_provider import get_credential_provider

    path = getattr(get_credential_provider(), "credentials_path", None)
    try:
        return path.read_bytes() if path is not None else None
    except OSError:
        return None


def _recover_credentials_file() -> None:
    """Put the file back after a migration that was cut short, and remove old
    temp files of killed writes (they hold the phrase or the keys)."""
    from totalreclaw.credential_provider import (
        credentials_lock,
        get_credential_provider,
    )
    from totalreclaw.hermes.auto_migrate import finish_cut_short_migration
    from totalreclaw.local_files import remove_stale_temps

    path = getattr(get_credential_provider(), "credentials_path", None)
    if path is None:
        return
    try:
        remove_stale_temps(path.parent / f".{path.name}")
        if os.path.lexists(path.parent / f"{path.name}.migrating"):
            with credentials_lock(path):
                finish_cut_short_migration(path)
    except OSError as err:  # also a busy lock: a migration is running
        logger.warning(
            "TotalReclaw: could not check for a cut-short migration (%s)",
            type(err).__name__,
        )


def _narrow_credentials_mode() -> None:
    """A ``credentials.json`` that others can read goes back to 0600. A start
    that writes nothing would otherwise leave it as another program made it."""
    from totalreclaw.credential_provider import get_credential_provider

    path = getattr(get_credential_provider(), "credentials_path", None)
    if path is None:
        return
    try:
        mode = os.stat(path).st_mode
        if stat.S_ISREG(mode) and mode & 0o077:
            os.chmod(path, 0o600)
    except OSError:
        pass  # no file, or not ours to change


def _move_phrase_to_keychain(path, read_bytes: bytes, mnemonic: str) -> bool:
    """A start changes the file only to move a plaintext phrase into the OS
    keychain, keeping every other field, and only while the file still holds
    what was read (#1065)."""
    import json

    from totalreclaw.credential_provider import atomic_write_text, credentials_lock
    from totalreclaw.credentials_wrap import is_marker, wrap_credentials

    try:
        stored = json.loads(read_bytes.decode("utf-8"))
        if is_marker(stored.get("mnemonic")):
            return False
        new = wrap_credentials({**stored, "mnemonic": mnemonic})
        if not is_marker(new.get("mnemonic")):
            return False  # no keychain: nothing to change
        with credentials_lock(path):
            return atomic_write_text(
                path, json.dumps(new, indent=2), only_if=read_bytes
            )
    except (OSError, ValueError, AttributeError):
        logger.warning("TotalReclaw: the phrase stays in credentials.json for now")
        return False


def _save_variable_phrase(mnemonic: str) -> bool:
    """Write the phrase of the variable to the file, unless the file holds
    another account. ``True`` when the file was written."""
    from totalreclaw.credential_provider import (
        CredentialsNotKept,
        credentials_lock,
        get_credential_provider,
    )
    from totalreclaw.credentials_wrap import is_marker, wrap_credentials

    provider = get_credential_provider()
    if provider.mode != "file":
        provider.save({"mnemonic": mnemonic})  # read-only: a no-op
        return False
    if _file_holds_another_account(mnemonic):
        return False
    existing = provider.load() or {}
    if is_marker(existing.get("mnemonic")) or (
        "mnemonic" not in existing and existing.get("recovery_phrase")
    ):
        return False
    wrapped = wrap_credentials({**existing, "mnemonic": mnemonic})  # keychain: no lock
    if wrapped == existing:
        return False
    try:
        with credentials_lock():
            if _file_holds_another_account(mnemonic):
                return False
            return provider.save(wrapped)
    except (CredentialsNotKept, OSError):
        return False  # the variable holds the phrase: run from it


def _file_holds_another_account(mnemonic: str) -> bool:
    from totalreclaw import credentials_wrap
    from totalreclaw.credential_provider import get_credential_provider
    from totalreclaw.hermes.auto_migrate import credentials_file_holds_account

    if not credentials_file_holds_account():
        return False
    try:
        stored = credentials_wrap.resolve_mnemonic(get_credential_provider().load())
    except credentials_wrap.KeychainEntryMissing:
        return True
    return not stored or stored.lower().split() != mnemonic.lower().split()


class AgentState:
    """Manages TotalReclaw client lifecycle, turn tracking, and message buffer.

    This is the core state class used by all agent integrations. It can be
    used directly by custom agents or wrapped by framework adapters.

    Usage::

        from totalreclaw.agent import AgentState

        state = AgentState(recovery_phrase="abandon abandon ...")
        # or auto-configure from env/credentials:
        state = AgentState()
    """

    #: All chats of a gateway share one state, and each has its own thread.
    #: Held for every switch between chats (``_locked``).
    _chat_lock = threading.RLock()

    def __init__(
        self,
        recovery_phrase: Optional[str] = None,
        server_url: Optional[str] = None,
    ):
        self._client = None
        # (#618) Fingerprint of credentials.json as last loaded/written by
        # THIS process; a change made by someone else (a replace-mode pair
        # completed by the sidecar) triggers an in-process reload.
        self._creds_fingerprint: Optional[tuple] = None
        # (#926) Set when the stored phrase is refused: the client stays
        # unconfigured, and every surface says why instead of "no account".
        self._refused_phrase: Optional[RefusedPhrase] = None
        self._turn_count = 0
        self._messages: list[dict] = []
        self._last_processed_idx = 0
        self._billing_cache: Optional[dict] = None
        self._billing_cache_time = 0.0
        self._extraction_interval = DEFAULT_EXTRACTION_INTERVAL
        self._max_facts = DEFAULT_MAX_FACTS
        self._min_importance = DEFAULT_MIN_IMPORTANCE
        self._recall_top_k = DEFAULT_RECALL_TOP_K
        # Server-advertised candidate-pool size (from billing features).
        # ``None`` until update_from_billing populates it; getter falls back
        # to env override then DEFAULT_MAX_CANDIDATE_POOL.
        self._max_candidate_pool_server: Optional[int] = None
        self._quota_warning: Optional[str] = None
        # A write refused for quota was announced this session (#747).
        self._write_quota_announced = False
        self._server_url = server_url
        self._session_id: Optional[str] = None
        # True when the current session id was derived from a host-provided id
        # (the host distinguishes conversations for us → don't idle-roll it).
        self._session_id_from_host: bool = False
        # monotonic() of the last turn — drives idle-timeout session rollover.
        self._last_activity: float = 0.0
        #: The same moment on the wall clock: the date of the messages, and the
        #: silence of a machine that slept (``time.monotonic`` stops then).
        self._last_turn_at: float = 0.0
        # Set when auto-extraction deferred (relay reads paused); per slot.
        self._extraction_deferred: bool = False
        # Consecutive extraction cycles that hit an LLM upstream outage
        # (internal #604); per slot, 0 when the last cycle was not an outage.
        self._extraction_outage_streak: int = 0
        self._extraction_cut_off_streak: int = 0
        # Per-conversation session isolation (parallel-chat fix). When the host
        # supplies a per-conversation id every turn (Hermes
        # ``MemoryProvider.sync_turn`` / the per-turn hooks), each conversation
        # gets its OWN slot — message buffer, turn counter, processed index,
        # session id — so interleaved/parallel conversations no longer collapse
        # into one session Crystal. Empty ⇒ legacy single-session behavior: the
        # live attributes above ARE the one and only slot.
        self._session_slots: dict[str, dict] = {}
        self._active_conversation_key: Optional[str] = None
        # 2.4.4rc2 (F7) — auto-extract pending-queue tracking. Each
        # post_llm_call appends an entry for the just-completed turn's
        # user message; the totalreclaw_remember tool consults this
        # buffer to suppress duplicates of content the next auto-
        # extraction batch will capture. Bounded to last 10 entries.
        self._pending_extract_buffer: list[dict] = []
        #: Normalized user messages a ``totalreclaw_remember`` was left to (#1098).
        self._explicit_saves: list[str] = []
        self._suppressed_manual_writes: int = 0
        # #662 — latch for the relay read-pause (episode, kind) last
        # announced in full to the user (via auto-recall or a tool
        # payload). None until the first pause; reset to None only when a
        # real success clears the underlying RelayClient record (never
        # merely because the re-probe deadline passed — see
        # ``pending_read_block_notice``).
        self._read_block_announced: Optional[tuple] = None

        # Apply env var overrides (highest priority)
        self._apply_env_overrides()

        # Configure from explicit params or auto-detect
        if recovery_phrase:
            self.configure(recovery_phrase)
        else:
            self._try_auto_configure()

    def _apply_env_overrides(self) -> None:
        """Apply env var overrides for extraction config (highest priority)."""
        interval_env = os.environ.get("TOTALRECLAW_EXTRACT_INTERVAL")
        if interval_env:
            try:
                self._extraction_interval = int(interval_env)
            except ValueError:
                pass

        importance_env = os.environ.get("TOTALRECLAW_MIN_IMPORTANCE")
        if importance_env:
            try:
                self._min_importance = int(importance_env)
            except ValueError:
                pass

        recall_top_k_env = os.environ.get("TOTALRECLAW_RECALL_TOP_K")
        if recall_top_k_env:
            try:
                val = int(recall_top_k_env)
                if val > 0:
                    self._recall_top_k = val
            except ValueError:
                pass

        max_facts_env = os.environ.get("TOTALRECLAW_MAX_FACTS_PER_EXTRACTION")
        if max_facts_env:
            try:
                val = int(max_facts_env)
                if val > 0:
                    self._max_facts = val
            except ValueError:
                pass

        self._env_interval_override = interval_env is not None
        self._env_importance_override = importance_env is not None
        self._env_recall_top_k_override = recall_top_k_env is not None
        self._env_max_facts_override = max_facts_env is not None

    def _try_auto_configure(self, persist: bool = True) -> None:
        """Try to configure from env vars or config file.

        Four-state credential precedence (Option E Phase 2 / #581,
        derived-bundle-v1.md §6 + the client-consistency patch):

          1. ``TOTALRECLAW_RECOVERY_PHRASE`` env (phrase) — retained,
             deprecated, emits a one-line nudge.
          2/3. Credential-provider payload (``file`` | ``external``) —
             sniff ``version``: ``2`` -> derived-bundle-v1 (unwrapped from
             the keychain first if ``keychain_wrapped``), otherwise legacy.
          4. Legacy: plaintext ``{"mnemonic": ...}`` (accepts the legacy
             ``recovery_phrase`` key too — Bug #7, QA 2026-04-20, preferring
             ``mnemonic`` when both are present) or the
             ``__keychain__:v1:<eoa>`` marker.

        Unknown ``version`` (present and not ``2``) is a **loud error** —
        never a silent downgrade to legacy handling. This is the one place
        a well-meaning ``try/except`` around the whole precedence chain
        would create a security bug (cred spec §3.2): a corrupted or
        future-format credential file must never be silently
        re-interpreted as a different, weaker format.
        """
        if persist:
            _recover_credentials_file()
        previous_refusal = getattr(self, "_refused_phrase", None)
        self._refused_phrase = None
        # 1. TOTALRECLAW_RECOVERY_PHRASE env — retained, deprecated.
        mnemonic = os.environ.get("TOTALRECLAW_RECOVERY_PHRASE", "")
        if mnemonic:
            logger.info(
                "TotalReclaw: configuring from TOTALRECLAW_RECOVERY_PHRASE. "
                "This env var is deprecated in favour of a derived-bundle-v1 "
                "credential — the phrase remains readable by any process "
                "that can read this host's environment for as long as it "
                "is set. See docs/guides/headless-deployment.md."
            )
            if self._refuse_stored_phrase(mnemonic, True, previous_refusal):
                return
            try:
                self._configure_from_variable(mnemonic, persist)
            except ValueError:
                if not self._record_unusable_phrase(mnemonic, True, previous_refusal):
                    raise
            return

        self._configure_from_stored(previous_refusal, persist)

    def _configure_from_variable(self, mnemonic: str, persist: bool) -> None:
        """Run from the variable. A file that holds another account is left
        alone: nothing else may hold that account's phrase."""
        self.configure(mnemonic, persist=False)
        if persist and _save_variable_phrase(mnemonic):
            self._record_credentials_fingerprint(wrote=True)

    def _configure_from_stored(
        self, previous_refusal: Optional[RefusedPhrase], persist: bool
    ) -> None:
        """Configure from the credential provider.

        No lock is held here: reading, the keychain and building the client can
        take long. The file is remembered as it was read, and a later write
        replaces only that (#1065), so a pairing meanwhile is kept and the next
        call reloads it."""
        if persist:
            _narrow_credentials_mode()
        self._read_fingerprint = self._credentials_fingerprint()
        read_bytes = _bytes_of_credentials_file()
        try:
            self._configure_from_payload(
                previous_refusal, persist=persist, only_if=read_bytes
            )
        finally:
            self._read_fingerprint = None

    def _configure_from_payload(
        self,
        previous_refusal: Optional[RefusedPhrase],
        persist: bool,
        only_if: Optional[bytes] = None,
    ) -> None:
        # cred-3 stage 3 — route credential discovery through the
        # credential-provider abstraction so Hermes can boot against an
        # env-var (TOTALRECLAW_EXTERNAL_CREDENTIALS_JSON) or mounted file
        # (TOTALRECLAW_EXTERNAL_CREDENTIALS_PATH) secret manager.
        # TOTALRECLAW_CREDENTIALS_PROVIDER=external switches transports;
        # default 'file' mode is byte-identical to the prior path.
        from totalreclaw.credential_provider import get_credential_provider

        creds = get_credential_provider().load()
        if creds is None:
            return

        # 2/3. version:2 -> derived-bundle-v1 (file or external transport;
        # both carry the same dict shape once loaded).
        version = creds.get("version")
        if version == 2:
            try:
                self._configure_from_v2_credentials(creds)
            except (ValueError, TypeError, KeyError):
                # A damaged bundle: stay unconfigured so that the plugin loads
                # and pairing can replace it. The exception is not logged: it
                # can hold key material.
                self._record_refusal(DAMAGED_BUNDLE_MESSAGE, False, previous_refusal)
            return
        if version is not None:
            # A number as it is; for anything else only its type (#926).
            shown = version if type(version) is int else type(version).__name__
            raise ValueError(
                f"credentials.json (or the credential-provider payload) has "
                f"an unrecognised version={shown}. Expected 2 (a "
                f"derived-bundle-v1 bundle) or no version key at all "
                f"(legacy plaintext/keychain-wrapped mnemonic). Refusing to "
                f"guess — an unknown version is never silently treated as "
                f"legacy."
            )

        # 4. Legacy: plaintext {"mnemonic": ...} / {"recovery_phrase": ...}
        # or the __keychain__:v1:<eoa> marker.
        #
        # cred-2 (internal#262): the mnemonic field may be a keychain
        # marker. Resolve it to the real phrase BEFORE ``configure`` so the
        # marker never reaches ``derive_keys_from_mnemonic`` (which would
        # reject it — but we want the real phrase, not a rejection).
        # KeychainEntryMissing → the entry is gone/locked, or the
        # kill-switch is armed on a wrapped file; log a clean, non-sensitive
        # warning and leave the agent unconfigured (same shape as a
        # missing-credentials boot). Never raises out of auto-configure.
        from totalreclaw import credentials_wrap

        try:
            mnemonic = credentials_wrap.resolve_mnemonic(creds)
        except credentials_wrap.KeychainEntryMissing as err:
            logger.warning("%s", str(err))
            return
        if mnemonic:
            if self._refuse_stored_phrase(mnemonic, False, previous_refusal):
                return
            try:
                self.configure(mnemonic, persist=persist, only_if=only_if)
            except ValueError:
                if not self._record_unusable_phrase(mnemonic, False, previous_refusal):
                    raise

    def _record_refusal(
        self, message: str, from_env: bool, previous: Optional[RefusedPhrase]
    ) -> None:
        self._refused_phrase = RefusedPhrase(message, from_env)
        if previous != self._refused_phrase:
            logger.warning("TotalReclaw: %s", message)

    def _record_unusable_phrase(
        self, mnemonic: str, from_env: bool, previous: Optional[RefusedPhrase]
    ) -> bool:
        """After :meth:`configure` failed: record a phrase that is not valid.
        ``False`` for a valid phrase, where something else failed."""
        try:
            if phrase_status(mnemonic.strip()) == "valid":
                return False
        except ValueError:  # a text core cannot read
            pass
        self._record_refusal(INVALID_PHRASE_MESSAGE, from_env, previous)
        return True

    def _refuse_stored_phrase(
        self, mnemonic: str, from_env: bool, previous: Optional[RefusedPhrase]
    ) -> bool:
        """Record a stored phrase that cannot be used (#926). Nothing is written.

        An explicit :meth:`configure` still raises; only the automatic start
        stays unconfigured, so that the plugin loads and can say why.
        """
        if not isinstance(mnemonic, str):
            return False
        try:
            problem = phrase_problem(mnemonic.strip())
        except ValueError:  # a text core cannot read
            problem = INVALID_PHRASE_MESSAGE
        if problem is None:
            return False
        self._record_refusal(problem, from_env, previous)
        return True

    @property
    def refused_phrase(self) -> Optional[RefusedPhrase]:
        """The refusal of the stored phrase or bundle, while there is no client."""
        if self._client is not None:
            return None
        return getattr(self, "_refused_phrase", None)

    def _configure_from_v2_credentials(self, creds: dict) -> None:
        """Build a ``DerivedBundle`` from a ``version: 2`` credentials dict
        and configure the client from it.

        Unwraps the secret ``{vault, signing}`` subtree from the keychain
        first when ``keychain_wrapped`` is set (desktop storage,
        derived-bundle-v1.md §4.3); otherwise *creds* already carries the
        full bundle (headless / external-provider storage).

        A missing/locked keychain entry is handled the same way the legacy
        v1 path handles it — log + leave the agent unconfigured — because
        it is an operational condition (temporarily can't reach the
        secret), not evidence of a corrupted credential file. A malformed
        bundle (bad hex, address/private-key mismatch, unknown
        ``signing.kind``, …) raises here: that IS evidence of corruption or
        tampering. The automatic start records it as a refusal (#926), so
        that the plugin loads and says so.
        """
        import json as _json

        from totalreclaw import bundle as bundle_module
        from totalreclaw import credentials_wrap

        if creds.get("keychain_wrapped"):
            account = creds.get("account")
            smart_account = (
                account.get("smart_account") if isinstance(account, dict) else None
            )
            if not smart_account:
                raise ValueError(
                    "credentials.json has version=2, keychain_wrapped=true, "
                    "but is missing account.smart_account — cannot locate "
                    "the keychain entry."
                )
            try:
                secret_json = credentials_wrap.unwrap_bundle(smart_account)
            except credentials_wrap.KeychainEntryMissing as err:
                logger.warning("%s", str(err))
                return
            try:
                secret = _json.loads(secret_json)
            except ValueError:
                secret = None
            if not isinstance(secret, dict):
                # Raised outside the except block: the decode error holds
                # the whole keychain entry.
                raise ValueError("The keychain entry for this bundle is not a JSON object.")
            # Build a CLEAN bundle dict containing only the canonical
            # BundleWire fields — core's parse_bundle_v1 rejects any extra
            # field (deny_unknown_fields, #587 review), so the discovery
            # metadata's own bookkeeping keys (keychain_wrapped, the
            # address-only `signing` half) must not ride along.
            full = {
                "version": creds.get("version"),
                "schema": creds.get("schema"),
                "vault": secret.get("vault"),
                "signing": secret.get("signing"),
                "account": creds.get("account"),
                "provisioned_at": creds.get("provisioned_at"),
                "provisioned_by": creds.get("provisioned_by"),
            }
        else:
            full = creds

        parsed_bundle = bundle_module.parse_bundle_v1(_json.dumps(full))
        self.configure_from_bundle(parsed_bundle)

    def configure(
        self,
        mnemonic: str,
        *,
        persist: bool = True,
        require_save: bool = False,
        only_if: Optional[bytes] = None,
    ) -> None:
        """Configure the TotalReclaw client with a mnemonic.

        Write policy (Bug #7 / Wave 2a):
          * If the credentials file already exists with ONLY the legacy
            ``recovery_phrase`` key, leave the legacy format in place —
            don't silently migrate on touch. The user may have external
            tooling reading that key. A full migration happens when the
            user re-onboards (explicit ``totalreclaw_setup`` call).
          * Otherwise (file missing, or already has ``mnemonic``), emit
            the canonical ``{"mnemonic": ...}`` shape. Matches what
            plugin 3.2.0 writes, giving cross-client portability.

        ``persist=False`` skips every credentials write (used by the
        read-only reload path). ``require_save=True`` (replace-mode
        pairing) makes a failed ``credentials.json`` write raise
        ``RuntimeError`` BEFORE the in-memory client is switched, so the
        process never runs on a phrase the file does not hold. ``only_if``
        (an automatic start) is the file as it was read: the only write is
        then the keychain move, and only while the file still holds that.
        """
        from totalreclaw.client import TotalReclaw
        # 2.3.3-rc.1 — single-source-of-truth default URL resolution.
        # Pull from totalreclaw.relay so the build-time staging/production
        # rewrite at ``_HARDCODED_DEFAULT_URL`` is the only knob.
        from totalreclaw.relay import _default_relay_url

        relay_url = self._server_url or _default_relay_url()
        new_client = TotalReclaw(mnemonic=mnemonic, relay_url=relay_url)

        # cred-3 stage 3 — route the credential write through the
        # credential-provider abstraction. In default ``file`` mode this is
        # byte-identical to the prior path. In ``external`` mode the
        # provider is read-only: secret-manager owns the source of truth,
        # so ``provider.save()`` returns ``False`` and we skip the write
        # (the secret already lives in the manager — no point writing to
        # disk and splitting the source of truth).
        from totalreclaw.credential_provider import get_credential_provider

        provider = get_credential_provider()

        should_preserve_legacy = False
        if provider.mode == "file":
            existing = provider.load()
            if (
                isinstance(existing, dict)
                and "mnemonic" not in existing
                and isinstance(existing.get("recovery_phrase"), str)
                and existing.get("recovery_phrase", "").strip() == mnemonic.strip()
            ):
                # Existing file has legacy ``recovery_phrase`` shape and
                # matches the configured mnemonic — leave the file
                # untouched (Bug #7 / Wave 2a write policy).
                should_preserve_legacy = True

        wrote = False
        if not should_preserve_legacy and persist:
            if provider.mode == "file" and only_if is not None:
                wrote = _move_phrase_to_keychain(
                    provider.credentials_path, only_if, mnemonic
                )
            elif provider.mode == "file":
                # cred-2 (internal#262): keychain-wrap the mnemonic at rest.
                # ``wrap_credentials`` stores the phrase in the OS keychain and
                # writes a marker in place of the mnemonic field; on any failure
                # (kill-switch / headless container with no backend) it returns
                # plaintext unchanged, so this stays a no-op-equivalent on
                # boxes without a keychain. Opportunistic upgrade: a legacy
                # plaintext file read on boot is re-saved here, so it gets
                # wrapped on first boot (best-effort, silent on failure).
                from totalreclaw.credentials_wrap import (
                    resolve_mnemonic as credentials_wrap_resolve,
                    wrap_credentials,
                )

                saved = wrote = provider.save(wrap_credentials({"mnemonic": mnemonic}))
                if require_save and saved:
                    # "Paired" only when the phrase reads back from disk.
                    stored = credentials_wrap_resolve(provider.load() or {})
                    saved = (stored or "").split() == mnemonic.split()
                if require_save and not saved:
                    raise RuntimeError(
                        "failed to write credentials.json; the previous "
                        "account was kept"
                    )
            else:
                # ``external`` mode is a no-op (read-only provider) — the
                # secret manager owns the mnemonic. Do NOT additionally wrap
                # it into the local keychain (would split the source of truth).
                provider.save({"mnemonic": mnemonic})

        self._client = new_client

        # 2.3.2-rc.1 (#192): clear any stale eager-account-register
        # latch attached by ``totalreclaw.hermes.hooks._eager_account_
        # register``. If the user re-pairs (different mnemonic) mid-
        # session, the new SA needs its own first-contact request to
        # the relay; without resetting the latch we'd silently skip
        # account creation for the new SA.
        if hasattr(self, "_eager_account_registered"):
            try:
                delattr(self, "_eager_account_registered")
            except AttributeError:
                pass

        self._record_credentials_fingerprint(wrote=wrote)
        logger.info("TotalReclaw configured: eoa=%s", self._client.eoa_address)

    def configure_from_bundle(self, bundle) -> None:
        """Configure the client from a ``derived-bundle-v1`` credential
        bundle (Option E Phase 2 / #581). No mnemonic anywhere — see
        ``TotalReclaw.from_bundle``.

        Unlike :meth:`configure`, this never writes ``credentials.json``
        (or a keychain entry) itself: the credential file was already
        written by whichever code path produced the bundle in the first
        place — ``hermes/auto_migrate.py`` (P2-9), the pair-completion
        sidecar (P2-10), or an operator's external-provider payload.
        ``configure_from_bundle`` only builds the in-memory client.
        """
        from totalreclaw.client import TotalReclaw
        from totalreclaw.relay import _default_relay_url

        relay_url = self._server_url or _default_relay_url()
        self._client = TotalReclaw.from_bundle(bundle, server_url=relay_url)

        # Same stale-latch reset as configure() — see the comment there.
        if hasattr(self, "_eager_account_registered"):
            try:
                delattr(self, "_eager_account_registered")
            except AttributeError:
                pass

        self._record_credentials_fingerprint()

        logger.info(
            "TotalReclaw configured from derived-bundle-v1: smart_account=%s",
            self._client.wallet_address,
        )

    def is_configured(self) -> bool:
        """Return True if the client is configured and ready."""
        return self._client is not None

    def get_client(self):
        """Return the TotalReclaw client, or None if not configured.

        If ``credentials.json`` was replaced on disk since this process last
        loaded it (a confirmed replace-mode pairing finished by the
        completion sidecar), the client is rebuilt from the new file first,
        so the running gateway never keeps serving the previous account.
        """
        self._reload_if_credentials_replaced()
        return self._client

    @staticmethod
    def _credentials_fingerprint() -> Optional[tuple]:
        """(inode, mtime_ns, size) of the file-mode credentials, or None
        (external provider mode, env-phrase mode, or no file)."""
        if os.environ.get("TOTALRECLAW_RECOVERY_PHRASE"):
            return None
        try:
            from totalreclaw.credential_provider import (
                _resolve_credentials_path,
                get_credential_provider,
            )

            if get_credential_provider().mode != "file":
                return None
            st = os.stat(_resolve_credentials_path())
        except Exception:  # noqa: BLE001 — never break a tool call on a stat
            return None
        return (st.st_ino, st.st_mtime_ns, st.st_size)

    def _record_credentials_fingerprint(self, wrote: bool = False) -> None:
        read = None if wrote else getattr(self, "_read_fingerprint", None)
        self._creds_fingerprint = read or self._credentials_fingerprint()

    def _reload_if_credentials_replaced(self) -> None:
        recorded = self._creds_fingerprint
        if recorded is None or self._client is None:
            return
        current = self._credentials_fingerprint()
        if current is None or current == recorded:
            return
        # Record first: a failed reload must not retry on every call.
        self._creds_fingerprint = current
        try:
            old_client = self._client
            self._try_auto_configure(persist=False)
            if self._client is not old_client:
                self._billing_cache = None
                self._billing_cache_time = 0.0
                logger.info(
                    "TotalReclaw: credentials.json changed on disk; reloaded "
                    "the in-process client."
                )
            else:
                # The new file did not load (missing, unparseable or partial):
                # say so instead of silently serving the previous account.
                logger.warning(
                    "TotalReclaw: credentials.json changed on disk but could "
                    "not be loaded; keeping the previous account until restart."
                )
        except Exception as err:  # noqa: BLE001 — keep serving the previous client
            # Exception class only, never exc_info/%r: a bundle parse error can
            # echo hex/JSON fragments of the credentials file (same rule as
            # pair/completion_sidecar.py).
            logger.warning(
                "TotalReclaw: credentials.json changed on disk but reloading "
                "it failed (err_type=%s); keeping the previous account until restart.",
                type(err).__name__,
            )

    # Session id (memq-3)
    #
    # In-memory only — never persisted to disk per the memq spec
    # (encrypted-blob-only). Populated on session start by the hermes
    # ``on_session_start`` hook, cleared on ``on_session_finalize``.
    # Consumers (extraction → Crystal → debrief) tag emissions with
    # this ID so all artefacts from one Hermes session share a key.
    @property
    def session_id(self) -> Optional[str]:
        """Current session UUIDv7, or ``None`` when no session active."""
        return self._session_id

    def start_session(self, external_id: Optional[str] = None) -> str:
        """Start a session, returning its id.

        If *external_id* is given (a host-provided conversation/session id, e.g.
        the ``session_id`` Hermes passes to ``on_session_start``), the session
        key is derived deterministically from it — so when the host distinguishes
        conversations (per Telegram chat/topic), TotalReclaw inherits that
        boundary instead of collapsing every parallel conversation into one id.
        Otherwise a fresh time-ordered UUIDv7 is minted. Repeated calls start a
        new session; the last-activity clock is reset either way.
        """
        if external_id:
            self._session_id = _session_id_from_host(external_id)
            self._session_id_from_host = True
        else:
            self._session_id = _uuid7()
            self._session_id_from_host = False
        self._last_activity = time.monotonic()
        if not self._messages:  # messages left from before keep their time
            self._last_turn_at = time.time()
        return self._session_id

    def end_session(self) -> None:
        """Clear the session id. Idempotent."""
        self._session_id = None
        self._session_id_from_host = False

    # ------------------------------------------------------------------
    # Per-conversation session slots (parallel-chat fix)
    #
    # The live ``_SLOT_FIELDS`` are the *active* conversation. Any other
    # conversation seen this lifecycle is stashed in ``_session_slots`` keyed
    # by the host's per-conversation id. ``activate_conversation`` swaps the
    # active slot. Work that takes time (a model call) gets a copy of its chat
    # (``chat_copy``, ``take_all_chats``), so that turns of other chats can come
    # in; ``hand_back`` then notes in the chat what was read.
    # When the host never supplies a per-conversation id these stay empty and
    # every method below is a no-op → byte-identical legacy behavior.
    # ------------------------------------------------------------------
    def _ensure_slot_store(self) -> None:
        """Lazily initialize the slot store. Defensive: legacy ``AgentState``
        subclasses / test mocks that override ``__init__`` without calling
        ``super().__init__()`` won't have set these, and every slot method must
        tolerate that (behave as a fresh single-session state)."""
        if not hasattr(self, "_session_slots"):
            self._session_slots = {}
        if not hasattr(self, "_active_conversation_key"):
            self._active_conversation_key = None

    def _capture_slot(self) -> dict:
        return {f: getattr(self, f, _SLOT_DEFAULTS.get(f)) for f in _SLOT_FIELDS}

    def _restore_slot(self, slot: dict) -> None:
        for f in _SLOT_FIELDS:
            setattr(self, f, slot.get(f, _SLOT_DEFAULTS[f]) if f in _SLOT_DEFAULTS else slot[f])

    def _blank_live_slot(self) -> None:
        """Reset the live conversation fields to a fresh, empty slot."""
        self._messages = []
        self._last_processed_idx = 0
        self._turn_count = 0
        self._pending_extract_buffer = []
        self._explicit_saves = []
        self._session_id = None
        self._session_id_from_host = False
        self._last_activity = 0.0
        self._last_turn_at = 0.0
        self._extraction_deferred = False
        self._extraction_outage_streak = 0
        self._extraction_cut_off_streak = 0
        self._extraction_worked = None

    def _chat_fields(self, key: Optional[str]) -> Optional[dict]:
        """Where the fields of the chat *key* are now, ``None`` if it has none."""
        self._ensure_slot_store()
        if key == self._active_conversation_key:
            return self.__dict__
        return self._session_slots.get(_DEFAULT_SLOT_KEY if key is None else key)

    @_locked
    def chat_copy(self, blank: bool = False, read: bool = False) -> "AgentState":
        """A copy of the live chat to work on without the lock. *blank*: with no
        messages, for messages that come from elsewhere (the queue). *read*: the
        caller reads the new messages now; they are not given to anybody else
        until ``hand_back``."""
        slot = self._capture_slot()
        if read:
            self.mark_messages_processed()
        if blank:
            slot.update(_messages=[], _last_processed_idx=0, _turn_count=0, _pending_extract_buffer=[],
                        _extraction_deferred=False, _extraction_outage_streak=0, _extraction_cut_off_streak=0)
        return _ChatCopy(self, self.active_conversation_key, slot)

    def _named_chat(self, external_id: Optional[str]) -> Optional[dict]:
        """The fields of the chat a caller names, the live chat without an id.
        ``None``: that chat has no finished turn yet."""
        self._ensure_slot_store()
        return self._chat_fields(external_id or self._active_conversation_key)

    @_locked
    def extraction_works(self, conversation: Optional[str] = None) -> bool:
        """Whether the last extraction reached a model: the one of this chat
        when it had one, else any."""
        worked = (self._named_chat(conversation) or {}).get("_extraction_worked") if conversation else None
        return (getattr(self, "_extraction_works", False) if worked is None else worked) is True

    @_locked
    def copy_of(self, external_id: Optional[str], read: bool = False) -> Optional["AgentState"]:
        """``chat_copy`` of the chat that asks (``_named_chat``)."""
        chat = self._named_chat(external_id)
        if chat is None or chat is self.__dict__:
            return None if chat is None else self.chat_copy(read=read)
        copy = _ChatCopy(self, external_id, chat)
        if read:
            chat["_last_processed_idx"] = len(chat["_messages"])
        return copy

    @_locked
    def hand_back(self, copy: "AgentState", read_after: bool = False) -> bool:
        """Give the messages that *copy* (made with ``read``) could not read back
        to their chat. False: the caller has to keep them, because the chat has
        ended, or because later messages were given out meanwhile (they would be
        read twice; *read_after* accepts that)."""
        unread = {id(m) for m in copy._messages[copy._last_processed_idx:]}
        chat = self._chat_fields(copy._active_conversation_key) or {}
        first = next((i for i, m in enumerate(chat.get("_messages", ())) if id(m) in unread), None)
        if unread and (first is None or (
                not read_after and chat["_last_processed_idx"] > first + len(unread))):
            return False
        if first is not None:
            chat["_last_processed_idx"] = min(chat["_last_processed_idx"], first)
        for field in ("_extraction_deferred", "_extraction_outage_streak", "_extraction_cut_off_streak"):
            chat[field] = getattr(copy, field)
        if copy._extraction_works is not None:
            chat["_extraction_worked"] = copy._extraction_works
        return True

    @_locked
    def activate_conversation(self, external_id: Optional[str]) -> None:
        """Route the live per-conversation state to the slot for *external_id*.

        Called once per turn with the host's per-conversation id (Hermes
        ``sync_turn`` / the per-turn hooks pass it). Each distinct id gets its
        own message buffer + turn counter + session id, so parallel/interleaved
        conversations no longer collapse into one session Crystal.

        No-op when *external_id* is falsy (legacy single-session behavior) or
        already the active conversation.
        """
        self._ensure_slot_store()
        if not external_id or external_id == self._active_conversation_key:
            return
        # Stash the currently-live slot so we can come back to it. Skip a still
        # empty legacy/default slot (the coarse, message-less state that
        # ``on_session_start`` set up before the first real turn) — it carries
        # no conversation content worth preserving.
        if self._active_conversation_key is not None:
            self._session_slots[self._active_conversation_key] = self._capture_slot()
        elif self._messages:
            self._session_slots[_DEFAULT_SLOT_KEY] = self._capture_slot()
        # Load the target slot if we've seen it, else mint a fresh one whose
        # session id is derived from the host id (per-conversation, stable).
        existing = self._session_slots.pop(external_id, None)
        if existing is not None:
            self._restore_slot(existing)
        else:
            self._blank_live_slot()
            self._session_id = _session_id_from_host(external_id)
            self._session_id_from_host = True
            self.note_activity()
        self._active_conversation_key = external_id

    @_locked
    def stash_active_conversation(self) -> None:
        """Move the live conversation into ``_session_slots``. Idempotent-ish:
        leaves the live slot blank afterwards."""
        self._ensure_slot_store()
        key = (
            _DEFAULT_SLOT_KEY
            if self._active_conversation_key is None
            else self._active_conversation_key
        )
        self._session_slots[key] = self._capture_slot()
        self._active_conversation_key = None
        self._blank_live_slot()

    @_locked
    def take_all_chats(self) -> list["AgentState"]:
        """Take every conversation out, newest first, for the end of a session.
        A turn that comes in later starts a conversation of its own."""
        self.stash_active_conversation()
        slots, self._session_slots = self._session_slots, {}
        return [self._taken_copy(key, slot) for key, slot in reversed(slots.items())]

    def _taken_copy(self, key: str, slot: dict) -> "AgentState":
        return _ChatCopy(self, None if key == _DEFAULT_SLOT_KEY else key, slot)

    @_locked
    def reset_chats(self, external_ids) -> None:
        """Drop these conversations, and the live one when it is one of them or
        has no id of its own. The others go on."""
        self._ensure_slot_store()
        for key in external_ids:
            self._session_slots.pop(key, None)
        if self._active_conversation_key is None or self._active_conversation_key in external_ids:
            self.clear_messages()
            self.reset_turn_counter()
            self._active_conversation_key = None

    @_locked
    def reset_conversations(self) -> None:
        """Drop all stashed conversation slots. Called at session boundaries."""
        self._session_slots = {}
        self._active_conversation_key = None

    @property
    def active_conversation_key(self) -> Optional[str]:
        """Host per-conversation id of the live slot, or ``None`` (legacy/default)."""
        self._ensure_slot_store()
        return self._active_conversation_key

    def capture_live_conversation(self) -> dict:
        """Snapshot of the live conversation slot, for ``carry_conversations``.

        Copies the list fields: ``clear_messages`` clears the live list in
        place, which would otherwise empty the carried segment too."""
        slot = self._capture_slot()
        for field, value in slot.items():
            if isinstance(value, list):
                slot[field] = list(value)
        return slot

    @_locked
    def keep_for_next_summary(self) -> bool:
        """The summary of this part could not be written now. Keep the messages
        that the next one may cover: each comes back once, and none when they
        already fill what a summary reads. False when nothing is left."""
        self._last_processed_idx = sum(
            not m.get("summary_tried") for m in self._messages[:self._last_processed_idx])
        self._messages[:] = [m for m in self._messages if not m.get("summary_tried")]
        for m in self._messages:
            m["summary_tried"] = True
        return 0 < sum(len(m.get("content") or "") for m in self._messages) < MAX_CONVERSATION_CHARS

    @_locked
    def carry_conversations(self, slots: dict) -> None:
        """Keep conversation slots across a session finalize (#630).

        A segment too short to crystallize is carried here, keyed by its host
        conversation id, instead of being dropped. A resumed conversation picks
        it up again (``activate_conversation``); one
        that never resumes is retired by the idle sweep. When it went on
        meanwhile, the segment goes in front of the new turns.
        """
        for key, slot in slots.items():
            chat = self._chat_fields(key)
            if chat is None:
                self._session_slots[_DEFAULT_SLOT_KEY if key is None else key] = slot
                continue
            # What is read stays in front, so that no turn is read twice.
            before, read = slot["_messages"], slot["_last_processed_idx"]
            now, now_read = chat["_messages"], chat["_last_processed_idx"]
            chat["_messages"] = before[:read] + now[:now_read] + before[read:] + now[now_read:]
            chat["_last_processed_idx"] = read + now_read
            chat["_explicit_saves"] = [*slot.get("_explicit_saves", []), *chat.get("_explicit_saves", [])][-20:]

    def is_idle(self, idle_seconds: int) -> bool:
        """True when the LIVE conversation has messages and its last turn was
        *idle_seconds* or more ago. Unlike ``should_roll_idle_session`` this
        covers host-derived session ids too: a gateway chat that Hermes never
        ends still gets a Crystal per burst (#630). ``0`` disables.

        Time the machine slept counts: yesterday's messages must be saved with
        yesterday's date, before today's first turn joins them."""
        if idle_seconds <= 0 or not self._messages or self._last_activity <= 0:
            return False
        return _quiet_seconds(self._last_activity, self._last_turn_at) >= idle_seconds

    @_locked
    def find_idle_slots(self, idle_seconds: int) -> list[str]:
        """Keys of STASHED conversation slots idle past *idle_seconds* — the
        conversations that have gone quiet and are ready to crystallize + retire.

        The live/active slot is never returned (it's the conversation currently
        being talked to). Returns ``[]`` when *idle_seconds* <= 0 (disabled) or a
        slot's activity clock was never set. Time the machine slept counts.
        """
        self._ensure_slot_store()
        if idle_seconds <= 0:
            return []
        idle: list[str] = []
        for key, slot in self._session_slots.items():
            last = slot.get("_last_activity", 0.0) or 0.0
            if last > 0 and _quiet_seconds(last, slot.get("_last_turn_at", 0.0) or 0.0) >= idle_seconds:
                idle.append(key)
        return idle

    def sweep_idle_slots(self, idle_seconds: int, finalize_one) -> int:
        """Crystallize + retire every stashed slot idle past *idle_seconds*.

        Each idle slot is taken out first, so nobody else works on it, and then
        given to ``finalize_one(chat)`` (the caller's per-conversation flush +
        Crystal). The live conversation is not touched. Returns the number of
        slots crystallized. ``finalize_one`` is the caller's responsibility to
        keep safe.
        """
        swept = 0
        for key in self.find_idle_slots(idle_seconds):
            with self._chat_lock:
                if key not in self.find_idle_slots(idle_seconds):
                    continue  # it spoke again, or another turn took it
                chat = self._taken_copy(key, self._session_slots.pop(key))
            finalize_one(chat)
            swept += 1
        return swept

    def note_activity(self) -> None:
        """Record that a turn just happened (feeds idle-timeout rollover)."""
        self._last_activity = time.monotonic()
        self._last_turn_at = time.time()

    def last_message_time(self) -> Optional[str]:
        """When the last turn happened (ISO 8601 UTC), ``None`` when unknown.

        An idle conversation is flushed on a later turn, maybe the next day, so
        the flush time is not when its messages were said."""
        if self._last_turn_at <= 0:
            return None
        return datetime.fromtimestamp(self._last_turn_at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    def should_roll_idle_session(self, idle_seconds: int) -> bool:
        """True when the active session has been idle past *idle_seconds*.

        Only rolls sessions we minted ourselves — a host-derived session id
        means the host owns the conversation boundary, so we never split it on a
        timer. Disabled when ``idle_seconds <= 0`` or no session/activity yet.
        """
        if idle_seconds <= 0:
            return False
        if self._session_id is None or self._session_id_from_host:
            return False
        if self._last_activity <= 0:
            return False
        return _quiet_seconds(self._last_activity, self._last_turn_at) >= idle_seconds

    # Turn tracking
    def reset_turn_counter(self) -> None:
        """Reset the turn counter (called at session start)."""
        self._turn_count = 0

    def increment_turn(self) -> None:
        """Increment the turn counter."""
        self._turn_count += 1

    @property
    def turn_count(self) -> int:
        """Current turn count."""
        return self._turn_count

    # Message buffer
    def add_message(self, role: str, content: str, groups: Optional[dict] = None) -> None:
        """Add a message to the buffer. ``groups`` says from which allowed
        groups it comes and when it was said (``chat_groups.may_use``); it
        stays with the message, also in the queue."""
        if content:
            self._messages.append({"role": role, "content": content, **({"groups": dict(groups)} if groups else {})})

    def _drop_blocked_messages(self) -> bool:
        """Forget the messages of a group that is not allowed any more. Every
        reader of the buffer asks this first. False: the owner's list cannot be
        read now, so nothing may be read and nothing is dropped."""
        kept = screen(self._messages)
        if kept is None:
            return False
        if len(kept) < len(self._messages):
            logger.info(
                "TotalReclaw: a group is no longer allowed; %d of its messages were dropped",
                len(self._messages) - len(kept),
            )
            ids = {id(m) for m in kept}
            self._last_processed_idx = sum(id(m) in ids for m in self._messages[:self._last_processed_idx])
            self._messages[:] = kept
            self._pending_extract_buffer = []
        return True

    def held_messages(self, unprocessed: bool = False) -> list[dict]:
        """The messages that cannot be read now, for a caller that is about to
        clear the buffer: it has to queue them. Usually empty."""
        if self._drop_blocked_messages():
            return []
        return self._messages[self._last_processed_idx if unprocessed else 0:]

    def get_unprocessed_messages(self) -> list[dict]:
        """Return messages that haven't been processed for extraction."""
        return self._messages[self._last_processed_idx:] if self._drop_blocked_messages() else []

    def has_unprocessed_messages(self) -> bool:
        """Return True if there are unprocessed messages."""
        return self._drop_blocked_messages() and self._last_processed_idx < len(self._messages)

    def mark_messages_processed(self) -> None:
        """Mark all current messages as processed."""
        self._last_processed_idx = len(self._messages)

    def get_all_messages(self) -> list[dict]:
        """Return all messages from the session (processed + unprocessed)."""
        return list(self._messages) if self._drop_blocked_messages() else []

    def clear_messages(self) -> None:
        """Clear all messages and reset the processed index."""
        self._messages.clear()
        self._last_processed_idx = 0
        self._extraction_deferred = False
        self._extraction_outage_streak = 0
        self._extraction_cut_off_streak = 0

    # ------------------------------------------------------------------
    # 2.4.4rc2 (F7) — pending-auto-extract buffer + suppression API.
    # See `plans/2026-05-29-skill-md-enforcement-hooks.md` for full
    # design. The buffer is bounded to the last 10 entries to cap
    # memory. The suppression check compares against the LAST
    # `lookback_turns` (default 3, matches the extraction cadence).
    # ------------------------------------------------------------------
    def track_pending_extract(self, user_message: str) -> None:
        """Record `user_message` for the current turn as pending auto-
        extraction. Called from the ``post_llm_call`` hook regardless
        of whether the every-N-turns extraction fires this turn —
        the entry is what the next batch will process.

        Defensive: tolerates state subclasses / mocks that don't
        initialise ``_pending_extract_buffer`` in their ``__init__``.
        Lazy-create the attribute on first use rather than crash with
        AttributeError. Surfaces the same behaviour for legacy
        ``_FakeState`` test mocks built before this attribute existed.
        """
        if not user_message or not user_message.strip():
            return
        if not hasattr(self, "_pending_extract_buffer"):
            self._pending_extract_buffer = []
        normalized = _normalize_for_dedup(user_message)
        self._pending_extract_buffer.append({
            "turn": getattr(self, "_turn_count", 0),
            "text": user_message.strip(),
            "text_normalized": normalized,
        })
        # Bound buffer to last 10 entries.
        if len(self._pending_extract_buffer) > 10:
            self._pending_extract_buffer = self._pending_extract_buffer[-10:]

    @_locked
    def manual_remember_is_dup_of_pending(
        self,
        text: str,
        lookback_turns: int = 3,
        conversation: Optional[str] = None,
    ) -> bool:
        """Return True if `text` is a near-duplicate of a recent user
        message that auto-extraction will capture. Used by
        ``totalreclaw_remember`` to suppress eager manual writes that
        would race the ``post_llm_call`` extraction pipeline.

        Heuristic: substring-containment of the normalized forms in
        either direction, against entries within `lookback_turns` of
        the current turn count. Embedding similarity would be more
        accurate but adds latency to every manual write; the
        substring check catches the common case (agent paraphrases
        the user's just-spoken sentence).

        ``conversation`` is the host's id of the chat that asks; without
        it the live chat counts.
        """
        if not text or not text.strip():
            return False
        norm = _normalize_for_dedup(text)
        if not norm:
            return False
        chat = self._named_chat(conversation) or {}
        cutoff = chat.get("_turn_count", 0) - lookback_turns
        for entry in chat.get("_pending_extract_buffer", ()):
            if entry["turn"] < cutoff:
                continue
            other = entry["text_normalized"]
            if not other:
                continue
            # Either direction of containment counts. Catches agent
            # paraphrase-shortening AND verbatim echo.
            if norm in other or other in norm:
                return True
        return False

    @_locked
    def mark_left_to_extraction(self, text: str, conversation: Optional[str] = None) -> None:
        """A save the user asked for was left to the extraction of this
        message (#1098): its batch is not dropped as refused. *conversation*
        as in ``manual_remember_is_dup_of_pending``."""
        norm = _normalize_for_dedup(text or "")
        chat = self._named_chat(conversation)
        if not norm or chat is None:
            return
        for entry in chat.get("_pending_extract_buffer", ()):
            other = entry["text_normalized"]
            if other and (norm in other or other in norm):
                chat["_explicit_saves"] = [*chat.get("_explicit_saves", []), other][-20:]

    def holds_explicit_save(self, content) -> bool:
        """Is *content* a message a save the user asked for was left to?"""
        saves = getattr(self, "_explicit_saves", None)
        return bool(saves) and isinstance(content, str) and _normalize_for_dedup(content) in saves

    def increment_suppressed_writes(self) -> None:
        """Increment the suppressed-manual-writes counter (F7)."""
        if not hasattr(self, "_suppressed_manual_writes"):
            self._suppressed_manual_writes = 0
        self._suppressed_manual_writes += 1

    def get_suppressed_writes_count(self) -> int:
        """Total manual ``totalreclaw_remember`` calls suppressed this
        session because they matched a pending auto-extract entry.
        Surfaced via ``totalreclaw_status`` so users can observe the
        dedup mechanism working."""
        return getattr(self, "_suppressed_manual_writes", 0)

    def clear_pending_extract_buffer(self) -> None:
        """Reset the pending-extract buffer + the suppressed-writes
        counter. Called at session boundaries (``on_session_start``,
        ``on_session_reset``) so the buffer reflects only the active
        session."""
        self._pending_extract_buffer = []
        self._suppressed_manual_writes = 0

    # Billing cache
    def get_cached_billing(self) -> Optional[dict]:
        """Return cached billing data if still valid."""
        if self._billing_cache and (time.time() - self._billing_cache_time) < BILLING_CACHE_TTL:
            return self._billing_cache
        return None

    def set_billing_cache(self, data: dict) -> None:
        """Cache billing data."""
        self._billing_cache = data
        self._billing_cache_time = time.time()

    def invalidate_billing_cache(self) -> None:
        """Drop the cached billing data so the next session start re-fetches it.

        Called when a write is refused for quota (relay 403), so the stale
        usage numbers don't suppress the quota warning until the TTL expires.
        Server-tuned settings already applied via ``update_from_billing`` stay
        in effect until the next fetch replaces them.
        """
        self._billing_cache = None
        self._billing_cache_time = 0.0

    # Extraction config
    def get_extraction_interval(self) -> int:
        """Return the extraction interval in turns."""
        return self._extraction_interval

    def get_max_facts_per_extraction(self) -> int:
        """Return the max facts per extraction batch."""
        return self._max_facts

    def get_min_importance(self) -> int:
        """Return the minimum importance threshold for extraction."""
        return self._min_importance

    def get_recall_top_k(self) -> int:
        """Return the recall top_k limit.

        Precedence (highest first):
          1. ``TOTALRECLAW_RECALL_TOP_K`` env var — applied at init by
             ``_apply_env_overrides`` and protected from server override.
          2. Billing-cache value (``features.recall_top_k``) — applied by
             ``update_from_billing`` at session start.
          3. ``DEFAULT_RECALL_TOP_K`` (16) — compile-time default.
        """
        return self._recall_top_k

    def get_max_candidate_pool(self) -> int:
        """Return the search candidate-pool size.

        Precedence (highest first), matching the ZeroClaw Rust crate:
          1. Tier-aware env override — ``CANDIDATE_POOL_MAX_PRO`` (pro) or
             ``CANDIDATE_POOL_MAX_FREE`` (free/unknown), resolved at call
             time so the tier from the live billing cache is respected.
          2. Billing-cache value (``features.max_candidate_pool``) — set by
             ``update_from_billing``, capped at ``MAX_SERVER_CANDIDATE_POOL``.
          3. ``DEFAULT_MAX_CANDIDATE_POOL`` (250) — compile-time default.
        """
        tier = (self.get_cached_billing() or {}).get("tier")
        env_name = (
            "CANDIDATE_POOL_MAX_PRO" if tier == "pro" else "CANDIDATE_POOL_MAX_FREE"
        )
        env_val = os.environ.get(env_name)
        if env_val:
            try:
                val = int(env_val)
                if val > 0:
                    return val
            except ValueError:
                pass
        if self._max_candidate_pool_server is not None:
            return self._max_candidate_pool_server
        return DEFAULT_MAX_CANDIDATE_POOL

    def update_from_billing(self, billing_status: dict) -> None:
        """Update extraction config from billing endpoint's features dict.

        Server config overrides defaults, but env vars override server config.
        """
        features = billing_status.get("features", {})
        if not features:
            return

        # Only apply server config if no env var override
        if not self._env_interval_override:
            server_interval = features.get("extraction_interval")
            if server_interval is not None:
                try:
                    self._extraction_interval = int(server_interval)
                except (ValueError, TypeError):
                    pass

        # Only apply server max_facts if no env var override
        if not self._env_max_facts_override:
            server_max_facts = features.get("max_facts_per_extraction")
            if server_max_facts is not None:
                try:
                    self._max_facts = int(server_max_facts)
                except (ValueError, TypeError):
                    pass

        server_pool = features.get("max_candidate_pool")
        if server_pool is not None:
            try:
                val = int(server_pool)
                if val > 0:
                    self._max_candidate_pool_server = min(val, MAX_SERVER_CANDIDATE_POOL)
            except (ValueError, TypeError):
                pass

        # Only apply server recall_top_k if no env var override
        if not self._env_recall_top_k_override:
            server_recall_top_k = features.get("recall_top_k")
            if server_recall_top_k is not None:
                try:
                    val = int(server_recall_top_k)
                    if val > 0:
                        self._recall_top_k = val
                except (ValueError, TypeError):
                    pass

    # Quota warning
    def set_quota_warning(self, warning: str) -> None:
        """Set a quota warning to inject on next pre_llm_call."""
        with _QUOTA_LOCK:
            self._quota_warning = warning

    def get_quota_warning(self) -> Optional[str]:
        """Return the pending quota warning, or None."""
        return self._quota_warning

    def clear_quota_warning(self) -> None:
        """Clear the quota warning after it has been shown."""
        with _QUOTA_LOCK:
            self._quota_warning = None

    def push_quota_notice(self, notice: str) -> None:
        """Queue *notice* for the next ``pre_llm_call`` without discarding a
        warning that is already pending (``set_quota_warning`` replaces it).
        The newer notice goes first."""
        with _QUOTA_LOCK:
            existing = self._quota_warning
            if not existing:
                self._quota_warning = notice
            elif notice not in existing:
                self._quota_warning = f"{notice}\n\n{existing}"

    # ------------------------------------------------------------------
    # Write-quota refusal (#747). Announced through the quota-warning slot
    # (``push_quota_notice``), once per session: ``on_session_start`` resets
    # the latch, and so does the first successful write after a refusal.
    # ------------------------------------------------------------------
    @property
    def write_quota_announced(self) -> bool:
        return bool(getattr(self, "_write_quota_announced", False))

    def announce_write_quota(self, notice: str) -> bool:
        """Queue a write-quota *notice* unless one was already announced this
        session. Returns ``True`` when it was queued."""
        if self.write_quota_announced:
            return False
        self._write_quota_announced = True
        self.push_quota_notice(notice)
        return True

    def mark_write_quota_announced(self) -> None:
        """Latch the refusal as announced without queueing a notice — for a
        tool whose own result already told the agent."""
        self._write_quota_announced = True

    def reset_write_quota_announcement(self) -> None:
        self._write_quota_announced = False

    # ------------------------------------------------------------------
    # Relay read pause (#662) — see
    # docs/specs/totalreclaw/read-error-surfacing.md §4.5. Distinct from
    # the write-quota warning above: this is a *read* denial (quota or
    # rate limit) surfaced through auto-recall / the recall tool, not the
    # `on_session_start` billing-cache write warning.
    # ------------------------------------------------------------------
    def _read_block_announced_marker(self) -> Optional[tuple]:
        if not hasattr(self, "_read_block_announced"):
            self._read_block_announced = None
        return self._read_block_announced

    def read_block_notice(self, blk: ReadBlockState) -> str:
        """Format a notice for read-pause episode *blk*.

        Full text the first time this ``(episode, kind)`` pair is seen
        (then latches it as announced); compact after that. Tracking
        ``kind`` alongside ``episode`` (not just the episode id) means a
        ``rate_limited`` -> ``read_quota`` transition WITHIN one episode
        (``RelayClient._set_read_block`` reuses the episode id on any
        re-block that isn't cleared by a success — a rate-limit denial
        followed by a quota denial before either clears keeps the same
        episode) still gets a fresh full announcement, so the user sees the
        quota wording (and upgrade link) rather than a stale compact line
        about the earlier rate limit. ``blk.episode < 0`` (an ephemeral,
        not-RelayClient-tracked state — see
        ``totalreclaw.relay.ephemeral_read_block_state``) always gets the
        full text, since there is no real episode counter to latch against.
        """
        from .read_block import format_read_block_notice

        self._read_block_announced_marker()
        if blk.episode < 0:
            return format_read_block_notice(blk, compact=False)
        marker = (blk.episode, blk.error.kind)
        already_announced = self._read_block_announced == marker
        self._read_block_announced = marker
        return format_read_block_notice(blk, compact=already_announced)

    def mark_read_block_announced(self, episode: int, kind: Optional[str] = None) -> None:
        """Latch ``(episode, kind)`` as announced without returning notice
        text.

        Used by tool handlers (e.g. Hermes ``totalreclaw_recall``) that
        build their own JSON payload via
        ``totalreclaw.agent.read_block.read_block_tool_payload`` instead of
        the plain-text notice, but still need to stop
        ``pending_read_block_notice`` from re-announcing the same episode
        later in the same turn.
        """
        self._read_block_announced = (episode, kind)

    def pending_read_block_notice(self, client) -> Optional[str]:
        """A read-pause notice for a pause NOT already surfaced this turn.

        Covers pauses triggered off-turn (background auto-extraction dedup,
        an import) rather than by the turn's own auto-recall. Returns:

          - the full notice, if there's a read-pause record not yet
            announced (by ``(episode, kind)``) — whether or not its
            re-probe deadline has passed (see below);
          - a one-time "working again" line, if a previously-announced
            episode's RECORD has since been cleared by an actual success
            (never merely by its deadline passing);
          - ``None`` otherwise (including: an active episode already
            announced this turn — e.g. by ``auto_recall`` just above this
            call in ``pre_llm_call``; or a record exists past its deadline
            but we have no live ``blk`` to format from yet).

        Deliberately keys the "still an unresolved episode" check off
        ``client.read_block_episode`` (the record, kept until a real
        success clears it), NOT ``client.read_block`` (the active view,
        which goes ``None`` on every re-probe-deadline expiry regardless of
        whether the NEXT probe re-blocks). Using the latter here produced a
        false-recovery loop: it announced "working again" — and reset the
        latch — every ~15 minutes even while genuinely still denied,
        because the deadline lapsing looks identical to a clear until the
        next probe's outcome is known.
        """
        self._read_block_announced_marker()
        if client is None:
            return None
        # ``getattr`` + an isinstance(int) check, not a bare
        # ``client.read_block_episode``: a loosely-mocked test client (bare
        # ``MagicMock()``) auto-vends a truthy, non-int attribute for
        # anything it wasn't told about, which must never be misread as a
        # real episode id. A real ``TotalReclaw.read_block_episode`` always
        # returns ``None`` or a real ``int``.
        episode = getattr(client, "read_block_episode", None)
        if isinstance(episode, bool) or not isinstance(episode, int):
            episode = None

        if episode is not None:
            # A record is on file — whether or not its deadline has passed,
            # this is NOT a recovery. Never latch "working again" here.
            blk = getattr(client, "read_block", None)
            if not isinstance(blk, ReadBlockState):
                # Deadline already passed (or a loosely-mocked client) —
                # no live state to format a fresh announcement from. Leave
                # the latch untouched (don't un-announce something we
                # already told the user, and don't fabricate a "working
                # again" the record contradicts).
                return None
            marker = (episode, blk.error.kind)
            if self._read_block_announced == marker:
                return None
            from .read_block import format_read_block_notice

            self._read_block_announced = marker
            return format_read_block_notice(blk, compact=False)

        # No record at all -> never blocked, or a real success cleared it
        # (``RelayClient._clear_read_block``). Only the latter case has a
        # previously-set latch to resolve into a one-time recovery line.
        if self._read_block_announced is not None:
            self._read_block_announced = None
            return "[totalreclaw] Memory lookups are working again."
        return None


class _ChatCopy(AgentState):
    """One chat of a state, to work on without the lock (``chat_copy``).

    It has its own message list (of the same messages, not of copies), counters
    and session id, and its own notes of a run. Everything else is read from
    and written to the shared state: account, settings, notices, billing."""

    _OWN = frozenset(_SLOT_FIELDS) | frozenset(_RUN_FIELDS) | {"_session_slots", "_active_conversation_key"}

    def __init__(self, shared: AgentState, key: Optional[str], slot: dict) -> None:
        self.__dict__.update(_RUN_FIELDS)
        self.__dict__.update(slot)
        self.__dict__.update(
            _shared=shared, _active_conversation_key=key, _session_slots={},
            _messages=list(slot["_messages"]),
        )

    def holds_explicit_save(self, content) -> bool:
        """Also a save that was noted after this copy was made."""
        with self._chat_lock:
            chat = self._shared._chat_fields(self._active_conversation_key) or {}
        self._explicit_saves = list(dict.fromkeys([*self._explicit_saves, *chat.get("_explicit_saves", [])]))
        return super().holds_explicit_save(content)

    def __getattr__(self, name):  # only for what the copy does not have itself
        if name == "_shared":
            raise AttributeError(name)
        return getattr(self._shared, name)

    def __setattr__(self, name, value) -> None:
        if name in self._OWN:
            self.__dict__[name] = value
        if name not in self._OWN or name == "_extraction_works":  # any chat can ask for that one
            setattr(self._shared, name, value)

    def __delattr__(self, name) -> None:
        delattr(self._shared, name)
