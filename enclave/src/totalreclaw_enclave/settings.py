"""Boot configuration: environment variables -> one frozen ``Settings``.

Rules (spec §3.1, §3.3, §8, §9; enclave brief):

* ``ENCLAVE_ENV`` is required and is one of ``dev``, ``staging``, ``prod``.
  There is no default: a service that silently fell back to ``dev`` (the
  deterministic test root) in production would be a key-custody failure.
* Relay URL, DataEdge, chain and CKD derivation root are fixed per
  environment. Only ``dev`` may point at a different relay: a fake one on this
  machine. Every ``Settings`` construction checks the four together, so no
  environment can hold a value of another one.
* A ``TOTALRECLAW_*`` variable stops the start. Those settings belong to the
  one account of a personal install of the client; this service serves many
  accounts and passes each setting itself.
* The address of the connect page, where a user types the recovery phrase, comes
  from a fixed list per environment.
* ``ENCLAVE_ALLOW_OWNER_EOA=1`` is refused when the environment is ``prod`` or
  the derivation root is the production root (spec §8 "Key handling"). The
  check runs on every ``Settings`` construction, so ``dataclasses.replace``
  cannot bypass it. ``dev`` and ``staging`` may set the flag; neither can
  reach the production relay, DataEdge or root.
* Error messages name the variable and the rule. They never echo the value.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Final, Literal, cast
from urllib.parse import SplitResult, urlsplit

from totalreclaw_enclave.errors import SafeMessageError

Env = Literal["dev", "staging", "prod"]
ENVS: Final[tuple[Env, ...]] = ("dev", "staging", "prod")

PROD_DERIVATION_ROOT: Final = "totalreclaw-enclave-v1/prod"
DERIVATION_ROOTS: Final[Mapping[Env, str]] = {
    "dev": "totalreclaw-enclave-v1/dev",
    "staging": "totalreclaw-enclave-v1/staging",
    "prod": PROD_DERIVATION_ROOT,
}

STAGING_RELAY_URL: Final = "https://api-staging.totalreclaw.xyz"
PROD_RELAY_URL: Final = "https://api.totalreclaw.xyz"
# Stored lowercase; compare lowercase. tests/test_settings.py checks both against
# contracts/deployed-addresses.json.
STAGING_DATA_EDGE: Final = "0xd3dce61edbcfc76c781a617bed722bbdc23a57c6"
PROD_DATA_EDGE: Final = "0xc445af1d4eb9fce4e1e61fe96ea7b8febf03c5ca"
GNOSIS_CHAIN_ID: Final = 100

PROD_SPA_ORIGIN: Final = "https://app.totalreclaw.xyz"
DEV_SPA_ORIGIN: Final = "http://127.0.0.1:5173"
# The preview pages of the vault app. Staging serves no other page.
STAGING_SPA_SUFFIX: Final = ".totalreclaw-app.pages.dev"
# The connect contract promises 90 days at most.
DEFAULT_GRANT_MAX_AGE_DAYS: Final = 90
# A vault in use holds a client and its memories in this process, so there is a limit.
# Production takes no vault until somebody sets one.
DEFAULT_MAX_VAULTS: Final[Mapping[str, int]] = {"dev": 25, "staging": 25, "prod": 0}
MOST_VAULTS: Final = 1000
DEFAULT_TRANSPARENCY_URL: Final = "https://totalreclaw.xyz/enclave"
DEV_PLACEHOLDER_HASH: Final = "0" * 64

_HEX64 = re.compile(r"[0-9a-f]{64}")
_ADDRESS = re.compile(r"0x[0-9a-f]{40}")
# NEAR account id rules (nomicon: 2-64 chars, lowercase alnum separated by - _ .).
_NEAR_ACCOUNT = re.compile(r"(?:[a-z\d]+[-_])*[a-z\d]+(?:\.(?:[a-z\d]+[-_])*[a-z\d]+)*")
_MEASUREMENT_ID = re.compile(r"[a-z0-9][a-z0-9_.:-]{0,63}")
_LOG_LEVELS: Final = ("DEBUG", "INFO", "WARNING", "ERROR")
# http:// public URLs are allowed on these hosts only, and only when
# ENCLAVE_ENV=dev (see _https_origin).
# A DNS name with a dot whose last label has a letter: no IP address, no "localhost".
_PUBLIC_NAME = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]")
_RELAY_HOSTS = frozenset({urlsplit(url).hostname for url in (STAGING_RELAY_URL, PROD_RELAY_URL)})
_LOOPBACK_HOSTS: Final = ("localhost", "127.0.0.1", "::1")


class SettingsError(SafeMessageError):
    """Invalid boot configuration. The message never contains a value."""


class Secret:
    """Wrapper for secret configuration values (added by later leaves).

    ``repr``/``str`` never reveal the value; call ``reveal()`` at the single
    point of use. ENC-2 has no secret settings; ENC-9 (NEAR AI API key) and
    ENC-11 (NEAR function-call key) add theirs as ``Secret``, never ``str``.
    """

    __slots__ = ("_value",)

    def __init__(self, value: str) -> None:
        self._value = value

    def reveal(self) -> str:
        return self._value

    def __repr__(self) -> str:
        return "Secret('***')"

    __str__ = __repr__

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Secret) and other._value == self._value

    def __hash__(self) -> int:
        return hash(("Secret", self._value))


@dataclass(frozen=True, slots=True)
class Settings:
    env: Env
    public_url: str
    bind_host: str
    bind_port: int
    db_path: Path
    log_level: str
    allow_owner_eoa: bool
    derivation_root: str
    relay_url: str
    data_edge: str
    chain_id: int
    near_contract: str | None
    measurement_id: str
    compose_hash: str
    os_image_hash: str
    inference_policy_version: str
    transparency_url: str
    spa_origin: str
    grant_max_age_days: int
    max_vaults: int
    operator_address: str | None
    require_invitation: bool
    # A key per sign-in that the owner adds to the account, instead of the owner's own key.
    session_keys: bool = False

    def __post_init__(self) -> None:
        # Every construction re-checks the refusal, including a
        # dataclasses.replace(settings, ...) after boot (ENC-11 swaps in
        # attested values that way). load_settings already refuses an unknown
        # ENCLAVE_ENV; this closes the replace(env=...) path, which would
        # otherwise sidestep the env == "prod" comparisons below.
        if self.env not in ENVS:
            raise SettingsError("Settings.env must be one of dev, staging, prod")
        assert_owner_eoa_permitted(self, self.derivation_root)
        _assert_one_environment(self)


def _split(name: str, value: str) -> SplitResult:
    """``urlsplit`` without its ``ValueError``, whose message repeats the value."""
    try:
        return urlsplit(value)
    except ValueError:
        raise SettingsError(f"{name} must be a valid URL") from None


def _relay_host(relay_url: str) -> str:
    return (_split("ENCLAVE_RELAY_URL", relay_url).hostname or "").rstrip(".")


def _assert_one_environment(s: Settings) -> None:
    """Relay, DataEdge, chain and derivation root must all be those of ``s.env``."""
    prod = s.env == "prod"
    if not prod and _relay_host(s.relay_url) == _relay_host(PROD_RELAY_URL):
        raise SettingsError("the production relay is refused unless ENCLAVE_ENV=prod")
    # Also compared with the staging constant: a wrong constant stops the start.
    if prod and _relay_host(s.relay_url) == _relay_host(STAGING_RELAY_URL):
        raise SettingsError("the staging relay is refused when ENCLAVE_ENV=prod")
    if prod and s.relay_url != PROD_RELAY_URL:
        raise SettingsError("only the production relay is allowed when ENCLAVE_ENV=prod")
    if s.env == "staging" and s.relay_url != STAGING_RELAY_URL:
        raise SettingsError("only the staging relay is allowed when ENCLAVE_ENV=staging")
    if s.env == "dev" and s.relay_url != STAGING_RELAY_URL:
        _https_origin("ENCLAVE_RELAY_URL", s.relay_url, allow_loopback_http=True)
        if _relay_host(s.relay_url) not in _LOOPBACK_HOSTS:
            raise SettingsError("ENCLAVE_RELAY_URL must be the staging relay or a relay on this machine")
    if not prod and s.data_edge.lower() == PROD_DATA_EDGE.lower():
        raise SettingsError("the production DataEdge is for ENCLAVE_ENV=prod only")
    if prod and s.data_edge.lower() == STAGING_DATA_EDGE.lower():
        raise SettingsError("the staging DataEdge is refused when ENCLAVE_ENV=prod")
    if s.data_edge != (PROD_DATA_EDGE if prod else STAGING_DATA_EDGE):
        raise SettingsError("the DataEdge is not the one fixed for ENCLAVE_ENV")
    if s.chain_id != GNOSIS_CHAIN_ID:
        raise SettingsError("the chain is not the one fixed for ENCLAVE_ENV")
    if s.derivation_root != DERIVATION_ROOTS[s.env]:
        raise SettingsError("the derivation root is not the one fixed for ENCLAVE_ENV")
    _assert_near_contract(s.env, s.near_contract)
    _assert_connect_page(s)
    if s.env != "dev":
        _assert_deployed(s)


def _assert_connect_page(s: Settings) -> None:
    """The page that asks for the recovery phrase is fixed here, not by whoever starts the process."""
    origin = _https_origin("ENCLAVE_SPA_ORIGIN", s.spa_origin, allow_loopback_http=s.env == "dev")
    host = urlsplit(origin).hostname or ""
    if s.env == "prod":
        allowed = origin == PROD_SPA_ORIGIN
    elif s.env == "staging":
        allowed = host.endswith(STAGING_SPA_SUFFIX)
    else:
        allowed = host in _LOOPBACK_HOSTS
    # The plain form only: a link and a CORS answer are made from this text.
    allowed = allowed and origin == s.spa_origin
    if not allowed:
        raise SettingsError("ENCLAVE_SPA_ORIGIN is not a connect page allowed for ENCLAVE_ENV")
    if not 1 <= s.grant_max_age_days <= DEFAULT_GRANT_MAX_AGE_DAYS:
        raise SettingsError(f"ENCLAVE_GRANT_MAX_AGE_DAYS must be 1 to {DEFAULT_GRANT_MAX_AGE_DAYS}")
    if not 0 <= s.max_vaults <= MOST_VAULTS:
        raise SettingsError(f"ENCLAVE_MAX_VAULTS must be 0 to {MOST_VAULTS}")
    if s.operator_address is not None and not _ADDRESS.fullmatch(s.operator_address):
        raise SettingsError("ENCLAVE_OPERATOR_ADDRESS must be 0x and 40 hex characters")


def _assert_deployed(s: Settings) -> None:
    """Outside dev: no development value, and a public address that hosts can reach."""
    for name, value, placeholder in (
        ("ENCLAVE_MEASUREMENT_ID", s.measurement_id, "dev"),
        ("ENCLAVE_COMPOSE_HASH", s.compose_hash, DEV_PLACEHOLDER_HASH),
        ("ENCLAVE_OS_IMAGE_HASH", s.os_image_hash, DEV_PLACEHOLDER_HASH),
        ("ENCLAVE_INFERENCE_POLICY_VERSION", s.inference_policy_version, "dev"),
    ):
        if value == placeholder:
            raise SettingsError(f"{name} holds the development value, which only ENCLAVE_ENV=dev may use")
    if s.env == "prod" and s.log_level == "DEBUG":
        raise SettingsError("ENCLAVE_LOG_LEVEL=DEBUG is refused when ENCLAVE_ENV=prod")
    # TODO(ENC-13): one fixed address per environment, once the names are decided.
    if _https_origin("ENCLAVE_PUBLIC_URL", s.public_url) != s.public_url:
        raise SettingsError("ENCLAVE_PUBLIC_URL must be a plain https origin")
    host = _host("ENCLAVE_PUBLIC_URL", s.public_url)
    if not _PUBLIC_NAME.fullmatch(host) or host in _RELAY_HOSTS:
        raise SettingsError("ENCLAVE_PUBLIC_URL must be the public name of this service")


def _assert_near_contract(env: Env, account: str | None) -> None:
    """Staging may use a contract on the NEAR testnet, prod needs one on the mainnet, dev has none."""
    if env == "dev":
        if account is not None:
            raise SettingsError("ENCLAVE_NEAR_CONTRACT must be unset when ENCLAVE_ENV=dev (no NEAR network)")
        return
    if account is None and env == "staging":
        return  # its root comes from the machine's key service until ENC-11
    if account is None or not (2 <= len(account) <= 64 and _NEAR_ACCOUNT.fullmatch(account)):
        raise SettingsError("ENCLAVE_NEAR_CONTRACT must be a NEAR account id")
    suffix = ".testnet" if env == "staging" else ".near"
    if not account.endswith(suffix):
        raise SettingsError(f"ENCLAVE_NEAR_CONTRACT must be a {suffix} account when ENCLAVE_ENV={env}")


def assert_owner_eoa_permitted(settings: Settings, derivation_root: str) -> None:
    """Refuse ``ENCLAVE_ALLOW_OWNER_EOA`` on production.

    Called by ``Settings.__post_init__`` with the settings' own root (so
    ``load_settings`` and every ``dataclasses.replace`` run it), and again by
    ENC-11 with the ``derivation_root`` read from the NEAR gate contract at boot.
    """
    if not settings.allow_owner_eoa:
        return
    if settings.env == "prod":
        raise SettingsError("ENCLAVE_ALLOW_OWNER_EOA is refused when ENCLAVE_ENV=prod")
    if derivation_root == PROD_DERIVATION_ROOT:
        raise SettingsError("ENCLAVE_ALLOW_OWNER_EOA is refused on the production derivation root")


def _get(environ: Mapping[str, str], name: str) -> str | None:
    value = environ.get(name)
    if value is None:
        return None
    value = value.strip()
    return value or None


def _require(environ: Mapping[str, str], name: str, env: Env) -> str:
    value = _get(environ, name)
    if value is None:
        raise SettingsError(f"{name} is required when ENCLAVE_ENV={env}")
    return value


def _host(name: str, value: str) -> str:
    """The validated, lower-case host of ``value``.

    Refuses userinfo (``https://host@evil.example`` would otherwise become the
    OAuth issuer in ENC-5) and a missing host. Shared by the origin check and
    the ``transparency_url`` check.
    """
    parts = _split(name, value)
    if parts.username is not None or parts.password is not None:
        raise SettingsError(f"{name} must not contain a username or password")
    host = parts.hostname
    if not host:
        raise SettingsError(f"{name} must include a hostname")
    return host.lower()


def _https_origin(name: str, value: str, *, allow_loopback_http: bool = False) -> str:
    """Normalise ``value`` to an origin: lower-case host, no trailing slash.

    https only, unless ``allow_loopback_http`` and the host is loopback (the
    dev default). Never echoes the value in an error.
    """
    host = _host(name, value)
    parts = urlsplit(value)
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise SettingsError(f"{name} must be an https origin with no path, query or fragment")
    scheme = parts.scheme
    if scheme != "https" and not (allow_loopback_http and scheme == "http" and host in _LOOPBACK_HOSTS):
        raise SettingsError(f"{name} must be an https origin with no path, query or fragment")
    try:
        port = parts.port
    except ValueError:
        raise SettingsError(f"{name} must include a valid port") from None
    host_part = f"[{host}]" if ":" in host else host
    default = port is None or (scheme, port) in (("https", 443), ("http", 80))
    netloc = host_part if default else f"{host_part}:{port}"
    return f"{scheme}://{netloc}"


def _bool_flag(environ: Mapping[str, str], name: str) -> bool:
    value = _get(environ, name)
    if value is None or value == "0":
        return False
    if value == "1":
        return True
    raise SettingsError(f"{name} must be 0 or 1")


def load_settings(environ: Mapping[str, str] | None = None) -> Settings:
    """Parse and validate the environment. Raises ``SettingsError``."""
    if environ is None:
        import os

        environ = os.environ

    raw_env = _get(environ, "ENCLAVE_ENV")
    if raw_env is None:
        raise SettingsError("ENCLAVE_ENV is required (dev, staging or prod)")
    if raw_env not in ENVS:
        raise SettingsError("ENCLAVE_ENV must be one of dev, staging, prod")
    env = cast(Env, raw_env)

    client_settings = sorted(name for name in environ if name.startswith("TOTALRECLAW_"))
    if client_settings:
        # A line without "=" can put a value into the name; name only a normal one.
        named = [name for name in client_settings if re.fullmatch(r"[A-Z0-9_]{1,64}", name)]
        raise SettingsError(
            f"{named[0] if named else 'a TOTALRECLAW_* variable'} must be unset: TOTALRECLAW_* settings belong to a personal install of the client"
        )

    derivation_root = DERIVATION_ROOTS[env]
    override_root = _get(environ, "ENCLAVE_DERIVATION_ROOT")
    if override_root is not None and override_root != derivation_root:
        raise SettingsError("ENCLAVE_DERIVATION_ROOT does not match the root fixed for ENCLAVE_ENV")

    # Relay + DataEdge: fixed per environment; dev may override the relay only.
    # Settings.__post_init__ checks that they belong together.
    if env == "prod":
        relay_url, data_edge = PROD_RELAY_URL, PROD_DATA_EDGE
    else:
        relay_url, data_edge = STAGING_RELAY_URL, STAGING_DATA_EDGE
    relay_override = _get(environ, "ENCLAVE_RELAY_URL")
    if relay_override is not None:
        relay_override = _https_origin("ENCLAVE_RELAY_URL", relay_override, allow_loopback_http=True)
        if env != "dev" and relay_override != relay_url:
            raise SettingsError("ENCLAVE_RELAY_URL may only be overridden when ENCLAVE_ENV=dev")
        relay_url = relay_override

    log_level = (_get(environ, "ENCLAVE_LOG_LEVEL") or "INFO").upper()
    if log_level not in _LOG_LEVELS:
        raise SettingsError("ENCLAVE_LOG_LEVEL must be DEBUG, INFO, WARNING or ERROR")

    port_raw = _get(environ, "ENCLAVE_PORT") or "8080"
    if not port_raw.isdigit() or not 1 <= int(port_raw) <= 65535:
        raise SettingsError("ENCLAVE_PORT must be an integer in 1..65535")

    if env == "dev":
        public_url = _https_origin(
            "ENCLAVE_PUBLIC_URL",
            _get(environ, "ENCLAVE_PUBLIC_URL") or "http://127.0.0.1:8080",
            allow_loopback_http=True,
        )
        db_path = Path(_get(environ, "ENCLAVE_DB_PATH") or ".enclave-dev/enclave.sqlite3")
        near_contract = _get(environ, "ENCLAVE_NEAR_CONTRACT")
        measurement_id = _get(environ, "ENCLAVE_MEASUREMENT_ID") or "dev"
        compose_hash = _get(environ, "ENCLAVE_COMPOSE_HASH") or DEV_PLACEHOLDER_HASH
        os_image_hash = _get(environ, "ENCLAVE_OS_IMAGE_HASH") or DEV_PLACEHOLDER_HASH
        inference_policy_version = _get(environ, "ENCLAVE_INFERENCE_POLICY_VERSION") or "dev"
    else:
        public_url = _https_origin("ENCLAVE_PUBLIC_URL", _require(environ, "ENCLAVE_PUBLIC_URL", env))
        db_path = Path(_require(environ, "ENCLAVE_DB_PATH", env))
        near_contract = _get(environ, "ENCLAVE_NEAR_CONTRACT")
        measurement_id = _require(environ, "ENCLAVE_MEASUREMENT_ID", env)
        compose_hash = _require(environ, "ENCLAVE_COMPOSE_HASH", env).lower()
        os_image_hash = _require(environ, "ENCLAVE_OS_IMAGE_HASH", env).lower()
        inference_policy_version = _require(environ, "ENCLAVE_INFERENCE_POLICY_VERSION", env)

    if not _MEASUREMENT_ID.fullmatch(measurement_id):
        raise SettingsError("ENCLAVE_MEASUREMENT_ID must match [a-z0-9][a-z0-9_.:-]{0,63}")
    for name, value in (("ENCLAVE_COMPOSE_HASH", compose_hash), ("ENCLAVE_OS_IMAGE_HASH", os_image_hash)):
        if not _HEX64.fullmatch(value):
            raise SettingsError(f"{name} must be 64 lowercase hex characters")
    if not _MEASUREMENT_ID.fullmatch(inference_policy_version):
        raise SettingsError("ENCLAVE_INFERENCE_POLICY_VERSION must match [a-z0-9][a-z0-9_.:-]{0,63}")

    transparency_url = _get(environ, "ENCLAVE_TRANSPARENCY_URL") or DEFAULT_TRANSPARENCY_URL
    # A full https URL (it carries a path), but the same host rules as the
    # origin check: no userinfo, a host must be present.
    _host("ENCLAVE_TRANSPARENCY_URL", transparency_url)
    if _split("ENCLAVE_TRANSPARENCY_URL", transparency_url).scheme != "https":
        raise SettingsError("ENCLAVE_TRANSPARENCY_URL must be an https URL")

    spa_raw = _get(environ, "ENCLAVE_SPA_ORIGIN")
    if spa_raw is None:
        if env == "staging":
            raise SettingsError("ENCLAVE_SPA_ORIGIN is required when ENCLAVE_ENV=staging")
        spa_raw = PROD_SPA_ORIGIN if env == "prod" else DEV_SPA_ORIGIN
    spa_origin = _https_origin("ENCLAVE_SPA_ORIGIN", spa_raw, allow_loopback_http=env == "dev")

    max_age_raw = _get(environ, "ENCLAVE_GRANT_MAX_AGE_DAYS") or str(DEFAULT_GRANT_MAX_AGE_DAYS)
    if not re.fullmatch(r"[0-9]{1,3}", max_age_raw):
        raise SettingsError(f"ENCLAVE_GRANT_MAX_AGE_DAYS must be 1 to {DEFAULT_GRANT_MAX_AGE_DAYS}")
    max_vaults_raw = _get(environ, "ENCLAVE_MAX_VAULTS") or str(DEFAULT_MAX_VAULTS[env])
    if not re.fullmatch(r"[0-9]{1,4}", max_vaults_raw):
        raise SettingsError(f"ENCLAVE_MAX_VAULTS must be 0 to {MOST_VAULTS}")
    operator = _get(environ, "ENCLAVE_OPERATOR_ADDRESS")

    return Settings(
        env=env,
        public_url=public_url,
        bind_host=_get(environ, "ENCLAVE_BIND_HOST") or "127.0.0.1",
        bind_port=int(port_raw),
        db_path=db_path,
        log_level=log_level,
        allow_owner_eoa=_bool_flag(environ, "ENCLAVE_ALLOW_OWNER_EOA"),
        derivation_root=derivation_root,
        relay_url=relay_url,
        data_edge=data_edge,
        chain_id=GNOSIS_CHAIN_ID,
        near_contract=near_contract,
        measurement_id=measurement_id,
        compose_hash=compose_hash,
        os_image_hash=os_image_hash,
        inference_policy_version=inference_policy_version,
        transparency_url=transparency_url,
        spa_origin=spa_origin,
        grant_max_age_days=int(max_age_raw),
        max_vaults=int(max_vaults_raw),
        operator_address=operator.lower() if operator is not None else None,
        session_keys=_bool_flag(environ, "ENCLAVE_SESSION_KEYS"),
        require_invitation=(
            _bool_flag(environ, "ENCLAVE_REQUIRE_INVITATION")
            if _get(environ, "ENCLAVE_REQUIRE_INVITATION") is not None
            else env != "dev"
        ),
    )
