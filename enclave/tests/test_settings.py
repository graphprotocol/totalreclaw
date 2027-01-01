from __future__ import annotations

import dataclasses
import json
from pathlib import Path

import pytest

from tests.support import prod_env, staging_env
from totalreclaw_enclave.settings import (
    DEV_PLACEHOLDER_HASH,
    GNOSIS_CHAIN_ID,
    PROD_DATA_EDGE,
    PROD_DERIVATION_ROOT,
    PROD_RELAY_URL,
    STAGING_DATA_EDGE,
    STAGING_RELAY_URL,
    Secret,
    Settings,
    SettingsError,
    assert_owner_eoa_permitted,
    load_settings,
)

REPO_ROOT = Path(__file__).resolve().parents[2]

RETIRED_STAGING_DATA_EDGE = "0xe7a4d2677b686e13775ba9092631089e35f0bb91"

STAGING_REQUIRED = (
    "ENCLAVE_PUBLIC_URL",
    "ENCLAVE_DB_PATH",
    "ENCLAVE_MEASUREMENT_ID",
    "ENCLAVE_COMPOSE_HASH",
    "ENCLAVE_OS_IMAGE_HASH",
    "ENCLAVE_INFERENCE_POLICY_VERSION",
)


def test_enclave_env_is_required() -> None:
    with pytest.raises(SettingsError, match="ENCLAVE_ENV is required"):
        load_settings({})


def test_unknown_env_is_refused_without_echoing_it() -> None:
    with pytest.raises(SettingsError) as info:
        load_settings({"ENCLAVE_ENV": "production"})
    assert "production" not in str(info.value)


def test_dev_defaults() -> None:
    s = load_settings({"ENCLAVE_ENV": "dev"})
    assert s.env == "dev"
    assert s.relay_url == STAGING_RELAY_URL
    assert s.data_edge == STAGING_DATA_EDGE
    assert s.chain_id == GNOSIS_CHAIN_ID
    assert s.derivation_root == "totalreclaw-enclave-v1/dev"
    assert s.near_contract is None
    assert s.compose_hash == DEV_PLACEHOLDER_HASH
    assert s.os_image_hash == DEV_PLACEHOLDER_HASH
    assert s.measurement_id == "dev"
    assert s.inference_policy_version == "dev"
    assert s.public_url == "http://127.0.0.1:8080"
    assert s.bind_host == "127.0.0.1"
    assert s.bind_port == 8080
    assert s.db_path == Path(".enclave-dev/enclave.sqlite3")
    assert s.allow_owner_eoa is False
    assert s.transparency_url == "https://totalreclaw.xyz/enclave"


def test_data_edges_match_the_deployment_record() -> None:
    # contracts/deployed-addresses.json says which contract each environment
    # writes to. When one of them moves, this test fails until settings follow.
    record = json.loads((REPO_ROOT / "contracts" / "deployed-addresses.json").read_text())
    live = {
        name: entry["eventfulDataEdge"].lower()
        for name, entry in record.items()
        if isinstance(entry, dict) and str(entry.get("status", "")).startswith("LIVE")
    }
    staging = [edge for name, edge in live.items() if name.startswith("staging")]
    prod = [edge for name, edge in live.items() if not name.startswith("staging")]
    assert staging == [STAGING_DATA_EDGE]
    assert prod == [PROD_DATA_EDGE]


def _settings(tmp_path: Path, env: str) -> Settings:
    if env == "dev":
        return load_settings({"ENCLAVE_ENV": "dev"})
    return load_settings(prod_env(tmp_path) if env == "prod" else staging_env(tmp_path))


@pytest.mark.parametrize(
    ("env", "change"),
    [
        ("prod", {"data_edge": STAGING_DATA_EDGE}),
        ("prod", {"data_edge": RETIRED_STAGING_DATA_EDGE}),
        ("prod", {"data_edge": ""}),
        ("prod", {"relay_url": STAGING_RELAY_URL}),
        ("prod", {"relay_url": "http://127.0.0.1:9999"}),
        ("prod", {"relay_url": "https://api.totalreclaw.xyz.example"}),
        ("prod", {"relay_url": "http://api.totalreclaw.xyz"}),
        ("prod", {"derivation_root": "totalreclaw-enclave-v1/staging"}),
        ("prod", {"chain_id": 84532}),
        ("staging", {"data_edge": PROD_DATA_EDGE}),
        ("staging", {"data_edge": RETIRED_STAGING_DATA_EDGE}),
        ("staging", {"relay_url": PROD_RELAY_URL}),
        ("staging", {"relay_url": "http://127.0.0.1:9999"}),
        ("staging", {"derivation_root": PROD_DERIVATION_ROOT}),
        ("dev", {"data_edge": PROD_DATA_EDGE}),
        ("dev", {"relay_url": PROD_RELAY_URL}),
        ("dev", {"derivation_root": PROD_DERIVATION_ROOT}),
        ("prod", {"near_contract": "enclave-staging.totalreclaw.testnet"}),
        ("prod", {"near_contract": None}),
        ("staging", {"near_contract": "enclave.totalreclaw.near"}),
        ("dev", {"near_contract": "enclave.totalreclaw.near"}),
    ],
)
def test_no_settings_mix_two_environments(tmp_path: Path, env: str, change: dict[str, object]) -> None:
    # Also after boot: every construction runs the check.
    with pytest.raises(SettingsError):
        dataclasses.replace(_settings(tmp_path, env), **change)


@pytest.mark.parametrize(
    ("start", "env"),
    [("dev", "prod"), ("staging", "prod"), ("prod", "staging"), ("prod", "dev"), ("dev", "staging")],
)
def test_settings_of_one_environment_cannot_be_relabelled(tmp_path: Path, start: str, env: str) -> None:
    with pytest.raises(SettingsError):
        dataclasses.replace(_settings(tmp_path, start), env=env)


@pytest.mark.parametrize(
    ("constant", "value", "message"),
    [
        ("PROD_DATA_EDGE", STAGING_DATA_EDGE, "staging DataEdge"),
        ("PROD_DATA_EDGE", "0x" + STAGING_DATA_EDGE[2:].upper(), "staging DataEdge"),
        ("PROD_RELAY_URL", STAGING_RELAY_URL, "staging relay"),
    ],
)
def test_a_wrong_constant_stops_the_start(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, constant: str, value: str, message: str
) -> None:
    monkeypatch.setattr(f"totalreclaw_enclave.settings.{constant}", value)
    with pytest.raises(SettingsError, match=message):
        load_settings(prod_env(tmp_path))


@pytest.mark.parametrize("name", ["ENCLAVE_RELAY_URL", "ENCLAVE_PUBLIC_URL", "ENCLAVE_TRANSPARENCY_URL"])
@pytest.mark.parametrize("value", ["https://u:SENTINEL@x\uff0f.example", "https://[SENTINEL"])
def test_an_address_that_cannot_be_parsed_is_not_repeated(name: str, value: str) -> None:
    with pytest.raises(SettingsError, match=name) as info:
        load_settings({"ENCLAVE_ENV": "dev", name: value})
    assert "SENTINEL" not in str(info.value) and info.value.__suppress_context__


@pytest.mark.parametrize(
    "value", ["https://API-Staging.TotalReclaw.xyz", "https://api-staging.totalreclaw.xyz:443/"]
)
def test_other_spellings_of_the_staging_relay_are_accepted(value: str) -> None:
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_RELAY_URL": value}).relay_url == STAGING_RELAY_URL


def test_a_value_inside_a_variable_name_is_not_repeated() -> None:
    with pytest.raises(SettingsError, match=r"^a TOTALRECLAW_\* variable must be unset") as info:
        load_settings({"ENCLAVE_ENV": "dev", "TOTALRECLAW_RECOVERY_PHRASE sentinel words": ""})
    assert "sentinel" not in str(info.value)


@pytest.mark.parametrize(
    "name",
    [
        "TOTALRECLAW_RECOVERY_PHRASE",
        "TOTALRECLAW_DATA_EDGE_ADDRESS",
        "TOTALRECLAW_SERVER_URL",
        "TOTALRECLAW_SESSION_ID",
        "TOTALRECLAW_TEST",
        "TOTALRECLAW_STATE_DIR",
        "TOTALRECLAW_A_FUTURE_NAME",
    ],
)
@pytest.mark.parametrize("env", ["dev", "staging", "prod"])
def test_client_settings_in_the_environment_stop_the_start(tmp_path: Path, env: str, name: str) -> None:
    # They configure the one account of a personal install. This service serves many.
    environ = {"dev": {"ENCLAVE_ENV": "dev"}, "staging": staging_env(tmp_path), "prod": prod_env(tmp_path)}[
        env
    ]
    with pytest.raises(SettingsError, match=name) as info:
        load_settings({**environ, name: "SENTINELVALUE"})
    assert "SENTINELVALUE" not in str(info.value)


@pytest.mark.parametrize("env", ["dev", "staging"])
def test_the_production_data_edge_is_refused_outside_prod(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, env: str
) -> None:
    monkeypatch.setattr("totalreclaw_enclave.settings.STAGING_DATA_EDGE", PROD_DATA_EDGE)
    environ = {"ENCLAVE_ENV": "dev"} if env == "dev" else staging_env(tmp_path)
    with pytest.raises(SettingsError, match="production DataEdge"):
        load_settings(environ)


def test_settings_are_frozen() -> None:
    s = load_settings({"ENCLAVE_ENV": "dev"})
    with pytest.raises(dataclasses.FrozenInstanceError):
        s.env = "prod"  # type: ignore[misc]


def test_staging_full_config(tmp_path: Path) -> None:
    s = load_settings(staging_env(tmp_path, ENCLAVE_COMPOSE_HASH="C" * 64))
    assert s.env == "staging"
    assert s.public_url == "https://enclave-staging.totalreclaw.xyz"
    assert s.relay_url == STAGING_RELAY_URL
    assert s.data_edge == STAGING_DATA_EDGE
    assert s.derivation_root == "totalreclaw-enclave-v1/staging"
    assert s.near_contract == "enclave-staging.totalreclaw.testnet"
    assert s.compose_hash == "c" * 64  # lowercased


@pytest.mark.parametrize("missing", STAGING_REQUIRED)
def test_staging_requires_each_variable(tmp_path: Path, missing: str) -> None:
    env = staging_env(tmp_path)
    del env[missing]
    with pytest.raises(SettingsError, match=missing):
        load_settings(env)


def test_prod_uses_prod_relay_and_data_edge(tmp_path: Path) -> None:
    s = load_settings(prod_env(tmp_path))
    assert s.relay_url == PROD_RELAY_URL
    assert s.data_edge == PROD_DATA_EDGE
    assert s.derivation_root == PROD_DERIVATION_ROOT


@pytest.mark.parametrize("flag", ["1", " 1 ", "1\n"])
def test_prod_refuses_owner_eoa_flag(tmp_path: Path, flag: str) -> None:
    with pytest.raises(SettingsError, match="ENCLAVE_ALLOW_OWNER_EOA is refused when ENCLAVE_ENV=prod"):
        load_settings(prod_env(tmp_path, ENCLAVE_ALLOW_OWNER_EOA=flag))


def test_dev_and_staging_allow_owner_eoa_flag(tmp_path: Path) -> None:
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_ALLOW_OWNER_EOA": "1"}).allow_owner_eoa is True
    assert load_settings(staging_env(tmp_path, ENCLAVE_ALLOW_OWNER_EOA="1")).allow_owner_eoa is True


def test_replace_cannot_bypass_the_owner_eoa_refusal(tmp_path: Path) -> None:
    # ENC-11 swaps attested values in with dataclasses.replace() after boot;
    # every construction re-runs the refusal.
    dev = load_settings({"ENCLAVE_ENV": "dev"})
    with pytest.raises(SettingsError, match="refused when ENCLAVE_ENV=prod"):
        dataclasses.replace(dev, env="prod", allow_owner_eoa=True)
    with pytest.raises(SettingsError, match="refused when ENCLAVE_ENV=prod"):
        dataclasses.replace(load_settings(prod_env(tmp_path)), allow_owner_eoa=True)
    staging = load_settings(staging_env(tmp_path, ENCLAVE_ALLOW_OWNER_EOA="1"))
    with pytest.raises(SettingsError, match="production derivation root"):
        dataclasses.replace(staging, derivation_root=PROD_DERIVATION_ROOT)
    assert dataclasses.replace(staging, measurement_id="m-2").allow_owner_eoa is True


def test_replace_cannot_sneak_in_an_unknown_env(dev_settings: Settings) -> None:
    # load_settings refuses a bad ENCLAVE_ENV, but the owner-EOA refusal only
    # compares env == "prod": replace(s, env="PROD") would sidestep it.
    with pytest.raises(SettingsError, match="must be one of dev, staging, prod"):
        dataclasses.replace(dev_settings, env="PROD")


@pytest.mark.parametrize(
    ("root", "error"),
    [
        ("totalreclaw-enclave-v1/staging", "ENCLAVE_DERIVATION_ROOT does not match"),
        ("totalreclaw-enclave-v1/dev", "ENCLAVE_DERIVATION_ROOT does not match"),
        (" totalreclaw-enclave-v1/prod ", "ENCLAVE_ALLOW_OWNER_EOA is refused when ENCLAVE_ENV=prod"),
    ],
)
def test_prod_root_override_cannot_enable_owner_eoa(tmp_path: Path, root: str, error: str) -> None:
    with pytest.raises(SettingsError, match=error):
        load_settings(prod_env(tmp_path, ENCLAVE_DERIVATION_ROOT=root, ENCLAVE_ALLOW_OWNER_EOA="1"))


def test_load_settings_reads_os_environ_by_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name, value in prod_env(tmp_path, ENCLAVE_ALLOW_OWNER_EOA="1").items():
        monkeypatch.setenv(name, value)
    monkeypatch.delenv("TOTALRECLAW_SERVER_URL")  # set by conftest.py for the client
    with pytest.raises(SettingsError, match="refused when ENCLAVE_ENV=prod"):
        load_settings()
    monkeypatch.setenv("ENCLAVE_ALLOW_OWNER_EOA", "0")
    s = load_settings()
    assert (s.env, s.allow_owner_eoa, s.derivation_root) == ("prod", False, PROD_DERIVATION_ROOT)


def test_owner_eoa_refused_on_prod_root_read_from_the_gate(tmp_path: Path) -> None:
    # ENC-11 re-checks with the derivation_root read from the NEAR gate contract.
    s = load_settings(staging_env(tmp_path, ENCLAVE_ALLOW_OWNER_EOA="1"))
    with pytest.raises(SettingsError, match="production derivation root"):
        assert_owner_eoa_permitted(s, PROD_DERIVATION_ROOT)
    assert_owner_eoa_permitted(s, "totalreclaw-enclave-v1/staging")


@pytest.mark.parametrize("value", ["true", "yes", "2", "on"])
def test_owner_eoa_flag_must_be_0_or_1(value: str) -> None:
    with pytest.raises(SettingsError, match="must be 0 or 1"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_ALLOW_OWNER_EOA": value})


def test_derivation_root_override_must_match_env(tmp_path: Path) -> None:
    with pytest.raises(SettingsError, match="ENCLAVE_DERIVATION_ROOT"):
        load_settings(staging_env(tmp_path, ENCLAVE_DERIVATION_ROOT=PROD_DERIVATION_ROOT))
    s = load_settings(staging_env(tmp_path, ENCLAVE_DERIVATION_ROOT="totalreclaw-enclave-v1/staging"))
    assert s.derivation_root == "totalreclaw-enclave-v1/staging"


def test_relay_override_only_in_dev(tmp_path: Path) -> None:
    s = load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_RELAY_URL": "http://127.0.0.1:9999/"})
    assert s.relay_url == "http://127.0.0.1:9999"
    with pytest.raises(SettingsError, match="only be overridden when ENCLAVE_ENV=dev"):
        load_settings(staging_env(tmp_path, ENCLAVE_RELAY_URL="http://127.0.0.1:9999"))


@pytest.mark.parametrize(
    "url",
    [
        PROD_RELAY_URL,
        PROD_RELAY_URL + "/",
        "https://api.totalreclaw.xyz/v1",
        "https://API.TotalReclaw.xyz",
        "https://api.totalreclaw.xyz:443",
        "https://api.totalreclaw.xyz.",
        "https://someone@api.totalreclaw.xyz",
    ],
)
def test_dev_refuses_the_production_relay(url: str) -> None:
    with pytest.raises(SettingsError, match="production relay is refused|ENCLAVE_RELAY_URL must"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_RELAY_URL": url})


@pytest.mark.parametrize(
    "url",
    [
        "https://relay.example",
        "http://127.0.0.1.example",
        "http://127.0.0.1:9/v1",
        "ftp://127.0.0.1",
        "127.0.0.1",
    ],
)
def test_a_dev_relay_is_staging_or_on_this_machine(url: str) -> None:
    with pytest.raises(SettingsError, match="ENCLAVE_RELAY_URL"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_RELAY_URL": url})


def test_near_contract_network_matches_env(tmp_path: Path) -> None:
    with pytest.raises(SettingsError, match=".testnet"):
        load_settings(staging_env(tmp_path, ENCLAVE_NEAR_CONTRACT="enclave.totalreclaw.near"))
    with pytest.raises(SettingsError, match=".near account"):
        load_settings(prod_env(tmp_path, ENCLAVE_NEAR_CONTRACT="enclave-staging.totalreclaw.testnet"))
    with pytest.raises(SettingsError, match="NEAR account id"):
        load_settings(staging_env(tmp_path, ENCLAVE_NEAR_CONTRACT="Bad Account.testnet"))


def test_only_staging_may_go_without_a_near_contract(tmp_path: Path) -> None:
    assert load_settings(staging_env(tmp_path, ENCLAVE_NEAR_CONTRACT="")).near_contract is None
    with pytest.raises(SettingsError, match="NEAR account id"):
        load_settings(prod_env(tmp_path, ENCLAVE_NEAR_CONTRACT=""))


def test_dev_refuses_a_near_contract() -> None:
    with pytest.raises(SettingsError, match="must be unset when ENCLAVE_ENV=dev"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_NEAR_CONTRACT": "enclave-staging.totalreclaw.testnet"})


def test_prod_refuses_debug_logging(tmp_path: Path) -> None:
    with pytest.raises(SettingsError, match="DEBUG is refused"):
        load_settings(prod_env(tmp_path, ENCLAVE_LOG_LEVEL="debug"))


@pytest.mark.parametrize(
    "overrides",
    [
        {"ENCLAVE_PUBLIC_URL": "http://enclave-staging.totalreclaw.xyz"},
        {"ENCLAVE_PUBLIC_URL": "https://enclave-staging.totalreclaw.xyz/mcp"},
        {"ENCLAVE_COMPOSE_HASH": "abc"},
        {"ENCLAVE_OS_IMAGE_HASH": "z" * 64},
        {"ENCLAVE_MEASUREMENT_ID": "Has Spaces"},
        {"ENCLAVE_PORT": "70000"},
        {"ENCLAVE_TRANSPARENCY_URL": "http://totalreclaw.xyz/enclave"},
    ],
)
def test_malformed_values_are_refused(tmp_path: Path, overrides: dict[str, str]) -> None:
    with pytest.raises(SettingsError):
        load_settings(staging_env(tmp_path, **overrides))


@pytest.mark.parametrize(
    "url",
    [
        "https://enclave@enclave-staging.totalreclaw.xyz",
        "https://enclave:secret@enclave-staging.totalreclaw.xyz",
    ],
)
def test_public_url_userinfo_is_refused(tmp_path: Path, url: str) -> None:
    # https://host@evil.example must not become the OAuth issuer (ENC-5).
    with pytest.raises(SettingsError, match="username or password"):
        load_settings(staging_env(tmp_path, ENCLAVE_PUBLIC_URL=url))


@pytest.mark.parametrize("url", ["https://", "https://:8443", "enclave-staging.totalreclaw.xyz"])
def test_public_url_without_a_host_is_refused(tmp_path: Path, url: str) -> None:
    with pytest.raises(SettingsError, match="hostname"):
        load_settings(staging_env(tmp_path, ENCLAVE_PUBLIC_URL=url))


def test_public_url_host_is_normalised_to_lowercase(tmp_path: Path) -> None:
    s = load_settings(staging_env(tmp_path, ENCLAVE_PUBLIC_URL="https://ENCLAVE-Staging.TotalReclaw.XYZ"))
    assert s.public_url == "https://enclave-staging.totalreclaw.xyz"
    s = load_settings(staging_env(tmp_path, ENCLAVE_PUBLIC_URL="https://Enclave-Staging.TotalClaw.XYZ:8443"))
    assert s.public_url == "https://enclave-staging.totalclaw.xyz:8443"


@pytest.mark.parametrize("url", ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])
def test_dev_public_url_accepts_http_on_loopback_hosts(url: str) -> None:
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_PUBLIC_URL": url}).public_url == url


@pytest.mark.parametrize("url", ["http://enclave-dev.totalreclaw.xyz", "http://192.168.1.10:8080"])
def test_dev_public_url_refuses_http_off_loopback(url: str) -> None:
    with pytest.raises(SettingsError, match="must be an https origin"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_PUBLIC_URL": url})


@pytest.mark.parametrize(
    "url",
    ["https://user@totalreclaw.xyz/enclave", "https://user:pw@totalreclaw.xyz/enclave"],
)
def test_transparency_url_userinfo_is_refused(tmp_path: Path, url: str) -> None:
    with pytest.raises(SettingsError, match="username or password"):
        load_settings(staging_env(tmp_path, ENCLAVE_TRANSPARENCY_URL=url))


def test_transparency_url_without_a_host_is_refused(tmp_path: Path) -> None:
    with pytest.raises(SettingsError, match="hostname"):
        load_settings(staging_env(tmp_path, ENCLAVE_TRANSPARENCY_URL="https:///enclave"))


def test_errors_never_echo_values(tmp_path: Path) -> None:
    sentinel = "SENTINELVALUE"
    cases = [
        {"ENCLAVE_ENV": sentinel},
        staging_env(tmp_path, ENCLAVE_PUBLIC_URL=f"http://{sentinel}.example"),
        staging_env(tmp_path, ENCLAVE_COMPOSE_HASH=sentinel),
        staging_env(tmp_path, ENCLAVE_NEAR_CONTRACT=f"{sentinel}.near"),
        {"ENCLAVE_ENV": "dev", "ENCLAVE_ALLOW_OWNER_EOA": sentinel},
    ]
    for env in cases:
        with pytest.raises(SettingsError) as info:
            load_settings(env)
        assert sentinel not in str(info.value)
        assert sentinel.lower() not in str(info.value)


def test_secret_never_reveals_itself_in_repr() -> None:
    secret = Secret("s3cr3t-value")
    assert "s3cr3t" not in repr(secret)
    assert "s3cr3t" not in str(secret)
    assert "s3cr3t" not in f"{secret}"
    assert secret.reveal() == "s3cr3t-value"


@pytest.mark.parametrize("value", ["PROD", "Prod", "development", "stage"])
def test_env_value_is_exact_lowercase(value: str) -> None:
    with pytest.raises(SettingsError, match="must be one of dev, staging, prod"):
        load_settings({"ENCLAVE_ENV": value})


def test_surrounding_whitespace_is_ignored() -> None:
    assert load_settings({"ENCLAVE_ENV": " dev \n"}).env == "dev"


@pytest.mark.parametrize(
    ("env", "origin"),
    [
        ("prod", "https://pr-1.totalreclaw-app.pages.dev"),
        ("prod", "https://app.totalreclaw.xyz.example"),
        ("prod", "https://app.totalreclaw.xyz:8443"),
        ("staging", "https://app.totalreclaw.xyz"),
        ("staging", "https://totalreclaw-app.pages.dev.example"),
        ("staging", "https://evil-totalreclaw-app.pages.dev"),
        ("staging", "http://pr-1.totalreclaw-app.pages.dev"),
        ("dev", "https://app.totalreclaw.xyz"),
        ("dev", "http://192.168.1.2:5173"),
    ],
)
def test_the_connect_page_is_on_a_fixed_list(tmp_path: Path, env: str, origin: str) -> None:
    base = _settings(tmp_path, env)
    environ = {"dev": {"ENCLAVE_ENV": "dev"}, "staging": staging_env(tmp_path), "prod": prod_env(tmp_path)}[
        env
    ]
    with pytest.raises(SettingsError, match="ENCLAVE_SPA_ORIGIN"):
        load_settings({**environ, "ENCLAVE_SPA_ORIGIN": origin})
    with pytest.raises(SettingsError, match="ENCLAVE_SPA_ORIGIN"):
        dataclasses.replace(base, spa_origin=origin)


def test_the_connect_page_is_a_plain_origin(tmp_path: Path) -> None:
    staging = load_settings(staging_env(tmp_path))
    for origin in (staging.spa_origin + "/other", staging.spa_origin + "/", staging.spa_origin + ":443"):
        with pytest.raises(SettingsError, match="ENCLAVE_SPA_ORIGIN"):
            dataclasses.replace(staging, spa_origin=origin)


def test_connect_page_defaults(tmp_path: Path) -> None:
    prod, staging = prod_env(tmp_path), staging_env(tmp_path)
    del prod["ENCLAVE_SPA_ORIGIN"], staging["ENCLAVE_SPA_ORIGIN"]
    assert load_settings(prod).spa_origin == "https://app.totalreclaw.xyz"
    assert load_settings({"ENCLAVE_ENV": "dev"}).spa_origin == "http://127.0.0.1:5173"
    with pytest.raises(SettingsError, match="ENCLAVE_SPA_ORIGIN is required"):
        load_settings(staging)


@pytest.mark.parametrize("value", ["0", "91", "365", "-1", "1.5", "a year", "\u0661"])
def test_the_age_of_a_connection_is_1_to_90_days(value: str) -> None:
    assert load_settings({"ENCLAVE_ENV": "dev"}).grant_max_age_days == 90
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_GRANT_MAX_AGE_DAYS": "30"}).grant_max_age_days == 30
    with pytest.raises(SettingsError, match="ENCLAVE_GRANT_MAX_AGE_DAYS"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_GRANT_MAX_AGE_DAYS": value})


@pytest.mark.parametrize("value", ["1001", "-1", "1.5", "many"])
def test_the_number_of_vaults_has_a_limit(value: str) -> None:
    assert load_settings({"ENCLAVE_ENV": "dev"}).max_vaults == 25
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_MAX_VAULTS": "3"}).max_vaults == 3
    assert load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_MAX_VAULTS": "0"}).max_vaults == 0
    with pytest.raises(SettingsError, match="ENCLAVE_MAX_VAULTS"):
        load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_MAX_VAULTS": value})


def test_production_takes_no_vault_until_somebody_says_so(tmp_path: Path) -> None:
    assert load_settings(prod_env(tmp_path)).max_vaults == 0
    assert load_settings(staging_env(tmp_path)).max_vaults == 25


def test_the_operator_address() -> None:
    assert load_settings({"ENCLAVE_ENV": "dev"}).operator_address is None
    given = load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_OPERATOR_ADDRESS": "0x" + "Ab" * 20})
    assert given.operator_address == "0x" + "ab" * 20
    for wrong in ("0x12", "ab" * 20, "0x" + "zz" * 20):
        with pytest.raises(SettingsError, match="ENCLAVE_OPERATOR_ADDRESS") as refused:
            load_settings({"ENCLAVE_ENV": "dev", "ENCLAVE_OPERATOR_ADDRESS": wrong})
        assert wrong not in str(refused.value)


@pytest.mark.parametrize("env", ["staging", "prod"])
@pytest.mark.parametrize(
    ("name", "field", "value"),
    [
        ("ENCLAVE_MEASUREMENT_ID", "measurement_id", "dev"),
        ("ENCLAVE_COMPOSE_HASH", "compose_hash", "0" * 64),
        ("ENCLAVE_OS_IMAGE_HASH", "os_image_hash", "0" * 64),
        ("ENCLAVE_INFERENCE_POLICY_VERSION", "inference_policy_version", "dev"),
    ],
)
def test_development_values_are_refused_outside_dev(
    tmp_path: Path, env: str, name: str, field: str, value: str
) -> None:
    environ = staging_env(tmp_path) if env == "staging" else prod_env(tmp_path)
    with pytest.raises(SettingsError, match=f"{name} holds the development value"):
        load_settings({**environ, name: value})
    with pytest.raises(SettingsError, match=f"{name} holds the development value"):
        dataclasses.replace(load_settings(environ), **{field: value})


def test_debug_logs_are_refused_in_prod_at_every_construction(tmp_path: Path) -> None:
    with pytest.raises(SettingsError, match="DEBUG is refused"):
        dataclasses.replace(load_settings(prod_env(tmp_path)), log_level="DEBUG")


@pytest.mark.parametrize(
    "url",
    [
        "https://localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://10.0.0.7:8443",
        "https://a..b",
        "https://enclave",
        "https://api.totalreclaw.xyz",
        "https://api-staging.totalreclaw.xyz",
    ],
)
@pytest.mark.parametrize("env", ["staging", "prod"])
def test_the_public_address_must_be_a_public_name(tmp_path: Path, env: str, url: str) -> None:
    environ = staging_env(tmp_path) if env == "staging" else prod_env(tmp_path)
    with pytest.raises(SettingsError, match="ENCLAVE_PUBLIC_URL must be the public name"):
        load_settings({**environ, "ENCLAVE_PUBLIC_URL": url})


def test_the_default_port_is_dropped(tmp_path: Path) -> None:
    settings = load_settings(staging_env(tmp_path, ENCLAVE_PUBLIC_URL="https://enclave.example:443/"))
    assert settings.public_url == "https://enclave.example"
    with pytest.raises(SettingsError, match="plain https origin"):
        dataclasses.replace(settings, public_url="https://enclave.example:443")
