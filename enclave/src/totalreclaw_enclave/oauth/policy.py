"""Fixed sign-in policy: redirect allowlist, known clients, lifetimes, caps, scopes.

Kept in one file so that one look shows every limit.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Final
from urllib.parse import urlsplit

from totalreclaw_enclave.mcp.auth import MCP_SCOPES

# Grok's two callbacks. Compared as exact strings, never normalised: the
# trailing slash of the second one is significant.
GROK_REDIRECT_URIS: Final[tuple[str, ...]] = (
    "https://grok.com/connectors/oauth/callback",
    "https://grok.com/connectors-oauth-exchange-code/",
)
# Which assistant a callback belongs to. The proof names it to the connect page,
# which shows names of its own for these ids.
ASSISTANT_OF_CALLBACK: Final[Mapping[str, str]] = {uri: "grok" for uri in GROK_REDIRECT_URIS}
# Every redirect URI of every client must be in this set.
REDIRECT_URI_ALLOWLIST: Final[frozenset[str]] = frozenset(ASSISTANT_OF_CALLBACK)


def assert_one_host(uris: Iterable[str]) -> None:
    """The connect page does not name the host and its rights yet, so there may be only one."""
    if len({urlsplit(uri).hostname for uri in uris}) != 1:
        raise ValueError("a second host needs a connect page that shows the host and its rights")


assert_one_host(REDIRECT_URI_ALLOWLIST)

# Known without registration. Seeded at startup.
PREREGISTERED_CLIENTS: Final[Mapping[str, tuple[str, ...]]] = {"grok": GROK_REDIRECT_URIS}

ALL_SCOPES: Final[frozenset[str]] = frozenset(MCP_SCOPES)
# Requested by some OAuth clients to ask for a refresh token; this server always
# issues one, so the scope is accepted and dropped.
IGNORED_SCOPES: Final[frozenset[str]] = frozenset({"offline_access"})

ACCESS_TOKEN_TTL_S: Final = 3600
REFRESH_TOKEN_IDLE_TTL_S: Final = 90 * 86400
# A host that did not get our answer may send the same refresh token again.
REFRESH_REPEAT_S: Final = 60
# This often within that time; after it, 429 until the time is over.
MAX_REPEATS: Final = 10
# Repeats in this many refreshes in a row are recorded in the audit log.
REPEATED_OFTEN: Final = 5
# A host refreshes about once an hour. More than this in an hour gets 429.
MAX_REFRESHES_PER_HOUR: Final = 30
# A new connection of a vault above this ends the one that was unused longest.
MAX_CONNECTIONS_PER_VAULT: Final = 20
AUTH_CODE_TTL_S: Final = 60
CONNECT_SESSION_TTL_S: Final = 1800
DCR_CLIENT_IDLE_TTL_S: Final = 90 * 86400

# Stored rows that anybody can cause. When a cap is reached the oldest unused
# row goes; a client with a live connection never does.
MAX_UNCONNECTED_CLIENTS: Final = 50_000
MAX_OPEN_SESSIONS: Final = 20_000


def redirect_uri_allowed(uri: str) -> bool:
    """Exact string membership in ``REDIRECT_URI_ALLOWLIST``."""
    return uri in REDIRECT_URI_ALLOWLIST


def assistant_of(redirect_uris: Iterable[str]) -> str | None:
    """Our name for the assistant that owns all these addresses, never a name that a client gave."""
    names = {ASSISTANT_OF_CALLBACK.get(uri) for uri in redirect_uris}
    return names.pop() if len(names) == 1 else None


def parse_scope(raw: str | None, allowed: frozenset[str] = ALL_SCOPES) -> frozenset[str] | None:
    """An RFC 6749 §3.3 ``scope`` value as a set, or ``None`` if it is invalid.

    Absent or empty means every scope in ``allowed``. Scope tokens are
    separated by single spaces; ``IGNORED_SCOPES`` are dropped; any other token
    outside ``allowed`` makes the whole value invalid. A value that is only
    ignored scopes also means every scope in ``allowed``.
    """
    if raw is None or raw == "":
        return allowed
    tokens = raw.split(" ")
    if any(token == "" for token in tokens):
        return None
    wanted = frozenset(tokens) - IGNORED_SCOPES
    if not wanted <= allowed:
        return None
    return wanted or allowed


def format_scopes(scopes: frozenset[str]) -> str:
    """Canonical storage and response form: sorted, space-separated."""
    return " ".join(sorted(scopes))
