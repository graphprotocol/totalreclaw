"""`totalreclaw` CLI — first-class entry point for setup + diagnostics.

Shipped in 2.3.1rc2 after Pedro's agent Hermes flagged a catch-22 in the
rc.1 UX: users who installed `pip install totalreclaw` standalone (no
Hermes, no OpenClaw) had nowhere to initialise the encrypted vault. The
`hermes setup` binary exists, but `pip install totalreclaw` with a bare
agent framework left users staring at a recovery-phrase-is-required
error with no CLI surface to reach.

Two subcommands:

* ``totalreclaw setup`` — interactive wizard that generates or restores a
  recovery phrase. Reuses the ``hermes setup`` logic via the shared
  :mod:`totalreclaw.hermes.cli` module so the two binaries behave
  identically. After writing credentials, eagerly derives the Smart
  Account address via RPC and persists it to ``credentials.json`` so
  subsequent status / doctor calls show the real address rather than
  ``pending``.

* ``totalreclaw doctor`` — health check. Verifies:
    - credentials.json exists, parses, mnemonic is a valid BIP-39 phrase.
    - Smart Account address is cached OR can be derived.
    - Embedding model is cached (Harrier-OSS-v1-270M ONNX).
    - An LLM provider key is present in env OR a Hermes config file.
    - Hermes plugin is registered (if Hermes is installed).
    - Relay URL is reachable (best-effort probe, 5s timeout).

Exit codes:
    0 — all healthy.
    1 — at least one issue (shown with a yellow ``warn`` or red ``fail``
        marker and a remediation hint).
    2 — setup not started (no credentials file) — a fast-path exit so
        doctor is the one place users see "run `totalreclaw setup`" loudly.

Coloured output is suppressed when stdout is not a TTY (plain text for
piped use).
"""
from __future__ import annotations

import argparse
import json
import subprocess
import shutil
import re
import platform
import os
import sys
from pathlib import Path
from typing import Optional

from totalreclaw.onboarding import CANONICAL_CREDENTIALS_PATH, detect_first_run
from totalreclaw.phrase_account import (
    NON_CANONICAL_WARNING,
    account_from_phrase,
    phrase_problem,
    phrase_status,
)
from totalreclaw.tls_info import classical_tls_message, tls_pq_status


# ---------------------------------------------------------------------------
# Coloured-output helpers (no dependency — ANSI escape codes only, fallback
# to plain text when stdout isn't a TTY)
# ---------------------------------------------------------------------------


def _is_color_stream(stream) -> bool:
    try:
        return bool(stream.isatty())
    except Exception:
        return False


def _c(code: str, text: str, stream=None) -> str:
    stream = stream if stream is not None else sys.stdout
    if _is_color_stream(stream):
        return f"\x1b[{code}m{text}\x1b[0m"
    return text


def _ok(text: str) -> str:
    return _c("32", f"[OK]    {text}")  # green


def _warn(text: str) -> str:
    return _c("33", f"[WARN]  {text}")  # yellow


def _fail(text: str) -> str:
    return _c("31", f"[FAIL]  {text}")  # red


def _info(text: str) -> str:
    return _c("36", f"[INFO]  {text}")  # cyan


# ---------------------------------------------------------------------------
# `setup` — delegates to totalreclaw.hermes.cli so the two binaries share
# the exact same wizard. After a successful setup, eagerly derives the
# Smart Account address.
# ---------------------------------------------------------------------------


def run_setup(
    credentials_path: Optional[Path] = None,
    emit_phrase: bool = False,
    allow_non_tty: bool = False,
) -> int:
    """Run the interactive setup wizard.

    Delegates to the shared hermes wizard (which in 2.3.1rc2 handles
    eager Smart Account resolution itself — see
    ``_try_eager_resolve_scope_address`` in ``hermes/cli.py``). This
    keeps behaviour identical across ``hermes setup`` and
    ``totalreclaw setup``.

    2.3.3 P0: the ``allow_non_tty`` flag propagates through to the
    shared wizard's agent-runtime gate. Default False — refuses to run
    from non-TTY stdin or known agent-runtime env. See the docstring
    in ``totalreclaw.hermes.cli._is_agent_runtime`` for the full
    phrase-safety rationale.
    """
    # Delay import so `totalreclaw doctor` on a setup-less box doesn't pay
    # for eth_account's import cost.
    from totalreclaw.hermes.cli import run_setup as _hermes_run_setup

    path = credentials_path if credentials_path is not None else CANONICAL_CREDENTIALS_PATH
    return _hermes_run_setup(
        credentials_path=path,
        emit_phrase=emit_phrase,
        allow_non_tty=allow_non_tty,
    )


# ---------------------------------------------------------------------------
# `doctor` — health check. Exits 0 if all green, 1 on warnings, 2 if
# setup hasn't been started.
# ---------------------------------------------------------------------------


def _copies_with_secrets(path: Path) -> list[str]:
    """Names of ``<credentials>.*`` files (``.bak``, ``.unreadable-<time>``, …)
    that hold a secret, or cannot be read and so may. Contents are not shown."""
    from totalreclaw.credentials_wrap import is_plaintext

    found = []
    try:
        # The second pattern is a write that was cut short (atomic_write_text).
        copies = sorted({
            *path.parent.glob(f"{path.name}.*"),
            *path.parent.glob(f".{path.name}.*.tmp"),
        })
    except OSError:
        return []
    for copy in copies:
        try:
            if not copy.is_file():
                continue
            data = copy.read_bytes()
            if not data.strip():
                continue
            parsed = json.loads(data.decode("utf-8"))
        except (OSError, ValueError):
            parsed = None
        if not isinstance(parsed, dict) or is_plaintext(parsed):
            found.append(copy.name)
    return found


_MAY_HOLD_PLAINTEXT = (
    "The file may hold your recovery phrase in plaintext. An agent with a shell "
    "or file tool can read it."
)


def _other_credentials_source() -> bool:
    """True when the client may read credentials from somewhere else."""
    from totalreclaw import credential_provider as cp

    return os.environ.get(cp.ENV_PROVIDER, "").strip().lower() == "external" or any(
        os.environ.get(name, "").strip()
        for name in (cp.ENV_EXTERNAL_JSON, cp.ENV_EXTERNAL_PATH, cp.ENV_CREDENTIALS_PATH)
    )


def hermes_environment() -> Optional[Path]:
    """The environment Hermes imports packages from, asked of Hermes itself (the
    same question as the install guide). ``None`` when it cannot be known: no
    ``hermes`` command, a Hermes without ``--run-module``, or an unexpected answer."""
    hermes = shutil.which("hermes")
    if not hermes:
        return None
    try:
        out = subprocess.run(
            [hermes, "--run-module", "site"], stdin=subprocess.DEVNULL,
            capture_output=True, text=True, timeout=30,
        ).stdout
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError):
        return None
    found = re.search(r"^ *'(/[^']*)/lib(?:64)?/[^'/]+/site-packages',*$", out, re.MULTILINE)
    if not found or not (Path(found[1]) / "pyvenv.cfg").is_file():
        return None
    return Path(found[1])


def _check_environment() -> int:
    """Print which Python and environment this check looks at. Returns the number
    of issues: 1 when Hermes says that it runs another environment that has no
    TotalReclaw."""
    here = Path(sys.prefix).resolve()
    print(_ok(f"Python {platform.python_version()} at {sys.executable} (environment {sys.prefix})"))
    theirs = hermes_environment()
    if theirs is not None:
        if theirs.resolve() == here:
            print(_ok("This is the environment that Hermes runs"))
            return 0
        if any(theirs.glob("lib*/python*/site-packages/totalreclaw-*.dist-info")):
            print(_warn(
                f"Hermes runs another environment: {theirs}. It has TotalReclaw too, and "
                f"the checks below are not about that copy. Run `{theirs}/bin/totalreclaw doctor`."
            ))
            return 0
        print(_fail(
            f"Hermes runs another environment, without TotalReclaw: {theirs}. The checks below are about "
            "this one. Install TotalReclaw into Hermes' environment "
            "(docs/guides/hermes-setup.md#install-procedure)."
        ))
        return 1
    installs = Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes").expanduser() / "installs"
    managed = [p.resolve() for p in installs.glob("*/environments/*/venv")]
    if managed and here not in managed:
        print(_warn(
            f"Hermes keeps its own environments under {installs}, and this is not one "
            "of them. It may not be the one that Hermes runs."
        ))
    return 0


def _check_embedding_library() -> None:
    """A warning when the embedding library was loaded before the switch for
    its usage reports was set. An advisory: it never counts as an issue."""
    import totalreclaw

    if totalreclaw._LIBRARY_LOADED_FIRST:
        print(_warn(
            "The embedding library was loaded before TotalReclaw, so its usage reports may be on. "
            "Set ORT_DISABLE_TELEMETRY=1 where this program is started."
        ))


def run_doctor(credentials_path: Optional[Path] = None, relay_url: Optional[str] = None) -> int:
    """Walk through a fixed checklist and print pass/fail for each step."""
    path = credentials_path if credentials_path is not None else CANONICAL_CREDENTIALS_PATH
    issues = 0
    setup_started = True

    print("TotalReclaw doctor — health check\n")

    issues += _check_environment()
    _check_embedding_library()

    # Check 0 — post-quantum TLS (#925). First, so it shows before setup too.
    # An advisory: it never counts as an issue.
    tls = tls_pq_status()
    if tls.hybrid_capable:
        print(_ok(
            f"TLS: this Python's {tls.short_version} can offer X25519MLKEM768; "
            "the connection uses it only if the relay offers it too"
        ))
    else:
        print(_warn(
            f"{classical_tls_message(tls)} Fix: run TotalReclaw on Python linked "
            "to OpenSSL 3.5 or newer (see "
            "docs/guides/hermes-setup.md#post-quantum-tls)."
        ))

    # --------------------------------------------------------------------
    # Check 1 — credentials.json exists + parses
    # --------------------------------------------------------------------
    if not path.exists():
        print(_fail(f"credentials.json not found at {path}"))
        print(f"        Run `totalreclaw setup` to create it.")
        setup_started = False
    else:
        try:
            raw = path.read_text(encoding="utf-8")
            data = json.loads(raw) if raw.strip() else {}
            if not isinstance(data, dict):
                print(_fail(f"credentials.json is not a JSON object"))
                print(_warn(_MAY_HOLD_PLAINTEXT))
                issues += 1
            else:
                print(_ok(f"credentials.json exists at {path}"))
        except (OSError, json.JSONDecodeError) as err:
            print(_fail(f"credentials.json is corrupt: {err}"))
            print(_warn(_MAY_HOLD_PLAINTEXT))
            issues += 1
            setup_started = False
        except UnicodeDecodeError:
            print(_fail("credentials.json is corrupt: not UTF-8 text"))
            print(_warn(_MAY_HOLD_PLAINTEXT))
            issues += 1
            setup_started = False

    if _other_credentials_source():
        print(_warn(
            "Another credentials source is configured. doctor does not check it."
        ))

    # #924: older copies beside the file can still hold the phrase.
    copies = _copies_with_secrets(path)
    if copies:
        print(_warn(
            "Other copies beside it may hold a secret in plaintext: "
            + ", ".join(copies)
        ))
        print("        Delete them once your recovery phrase is saved somewhere else.")

    if not setup_started:
        # No point running the rest of the checks; user needs to set up first.
        return 2

    # Re-read data for the remaining checks (we know file exists now).
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw) if raw.strip() else {}
    except Exception:
        data = {}
    if not isinstance(data, dict):  # already reported above
        data = {}

    # cred-2 (internal#262): the mnemonic field may be a keychain marker —
    # resolve it to the real phrase before validating. On a wrapped file
    # whose keychain entry is gone/locked (or the kill-switch is armed on a
    # headless box), surface a clean, non-sensitive FAIL and skip the
    # BIP-39 check rather than crash.
    from totalreclaw.credentials_wrap import (
        KeychainEntryMissing,
        is_plaintext,
        resolve_mnemonic,
    )

    mnemonic = ""
    keychain_resolve_failed = False
    # Derived-bundle credentials (version 2, schema derived-bundle-v1) hold
    # no phrase by design: the phrase never reaches this host. Accept the
    # shape instead of reporting a missing mnemonic.
    is_bundle = (
        isinstance(data, dict)
        and data.get("version") == 2
        and data.get("schema") == "derived-bundle-v1"
    )
    if is_bundle:
        print(_ok("credentials.json is a derived bundle (recovery phrase not stored on this host)"))
    try:
        mnemonic = (
            resolve_mnemonic(data) if isinstance(data, dict) and not is_bundle else ""
        )
    except KeychainEntryMissing as err:
        print(_fail(str(err)))
        keychain_resolve_failed = True
        issues += 1

    # --------------------------------------------------------------------
    # Check 2 — mnemonic is a valid BIP-39 phrase
    # --------------------------------------------------------------------
    if not keychain_resolve_failed and not is_bundle:
        if not isinstance(mnemonic, str) or not mnemonic.strip():
            print(_fail("credentials.json has no mnemonic field"))
            issues += 1
        else:
            try:
                stored = mnemonic.strip()
                problem = phrase_problem(stored)
                if problem:
                    print(_fail(problem))
                    issues += 1
                else:
                    status = phrase_status(stored)
                    # eth_account is the client's own EOA path: keep proving it.
                    account_from_phrase(stored)
                    if status == "non_canonical_whitespace":
                        print(_warn(NON_CANONICAL_WARNING))
                    else:
                        print(_ok("Recovery phrase is a valid BIP-39 phrase"))
            except Exception:
                print(_fail("Recovery phrase validation failed (not a valid BIP-39 mnemonic)"))
                issues += 1

    # #924: an advisory, not an issue. Says nothing from the file.
    if is_plaintext(data):
        print(_warn(
            "Credentials are stored in plaintext. An agent with a shell or file "
            "tool can read them."
        ))
        print("        Use the OS keychain, or an external secret provider to keep the "
              "phrase off the disk (docs/guides/headless-deployment.md).")
        print("        Neither keeps it from an agent that runs as your user.")

    # --------------------------------------------------------------------
    # Check 3 — Smart Account address
    # --------------------------------------------------------------------
    # The address is computed from the key; a saved one is only compared.
    # The variable comes first, as at a start of the client.
    owner = computed = None
    env_phrase = os.environ.get("TOTALRECLAW_RECOVERY_PHRASE", "")
    try:
        from totalreclaw.client import (
            _get_eoa_address,
            file_address_note,
            smart_account_of_owner,
        )

        if env_phrase:
            if not phrase_problem(env_phrase.strip()):
                owner = _get_eoa_address(env_phrase.strip())
        elif is_bundle:
            from eth_account import Account

            key = data["signing"].get("private_key")
            if not key:
                # A keychain-wrapped file: the key is in the keychain entry.
                # The file's own address fields are not used.
                from totalreclaw.credentials_wrap import unwrap_bundle

                entry = unwrap_bundle(data["account"]["smart_account"])
                key = json.loads(entry)["signing"]["private_key"]
            owner = Account.from_key(key).address
        elif isinstance(mnemonic, str) and mnemonic.strip():
            owner = _get_eoa_address(mnemonic.strip())
        if owner:
            computed = smart_account_of_owner(owner)
    except Exception:
        computed = None
    saved = data.get("scope_address") or data.get("wallet_address")
    if not saved and isinstance(data.get("account"), dict):
        saved = data["account"].get("smart_account")
    if computed and env_phrase:
        print(_ok(
            f"Smart Account address: {computed} "
            "(of TOTALRECLAW_RECOVERY_PHRASE, which is used instead of the file)"
        ))
    elif computed:
        print(_ok(f"Smart Account address: {computed}"))
        note = file_address_note(saved, owner, computed) if isinstance(saved, str) and saved.strip() else None
        if note:
            print(_warn(note))
    elif env_phrase or is_bundle or (isinstance(mnemonic, str) and mnemonic.strip()):
        print(_warn("The Smart Account address could not be computed from the key"))
        issues += 1

    # --------------------------------------------------------------------
    # Check 4 — embedding model cached
    # --------------------------------------------------------------------
    try:
        # The embedding module lazy-initialises a singleton; we just probe
        # the HF cache path to see if the model has already been downloaded.
        hf_cache_root = Path(
            os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface"))
        )
        hub_cache = hf_cache_root / "hub"
        # Harrier model id follows HF's `models--owner--repo` pattern.
        candidates = (
            list(hub_cache.glob("models--*harrier*"))
            if hub_cache.exists()
            else []
        )
        if candidates:
            print(_ok(f"Embedding model cached under {candidates[0].name}"))
        else:
            print(_warn("Embedding model NOT cached — first recall will download ~216 MB from HuggingFace"))
            # Not counted as an issue — it's a first-run one-time cost.
    except Exception as err:
        print(_warn(f"Could not verify embedding-model cache: {err}"))

    # --------------------------------------------------------------------
    # Check 5 — LLM provider key present
    # --------------------------------------------------------------------
    env_keys = [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "ZAI_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_API_KEY",
        "MISTRAL_API_KEY",
        "GROQ_API_KEY",
        "DEEPSEEK_API_KEY",
        "OPENROUTER_API_KEY",
        "XAI_API_KEY",
    ]
    present = [k for k in env_keys if os.environ.get(k)]
    if present:
        print(_ok(f"LLM provider key(s) present in env: {', '.join(present)}"))
    else:
        print(_warn("No LLM provider key found in env (auto-extraction may be disabled)"))
        print(
            "        Set one of: " + ", ".join(env_keys[:4]) + ", ..."
        )

    # --------------------------------------------------------------------
    # Check 6 — Hermes plugin registered (if Hermes is installed)
    # --------------------------------------------------------------------
    try:
        import importlib

        importlib.import_module("hermes_agent")
        hermes_installed = True
    except ImportError:
        hermes_installed = False

    if hermes_installed:
        # Check Hermes plugin entry point
        try:
            from importlib.metadata import entry_points

            eps = entry_points()
            if hasattr(eps, "select"):
                hermes_eps = list(eps.select(group="hermes_agent.plugins"))
            else:
                hermes_eps = eps.get("hermes_agent.plugins", [])  # type: ignore
            tr_registered = any(ep.name == "totalreclaw" for ep in hermes_eps)
            if tr_registered:
                print(_ok("Hermes plugin entry-point `totalreclaw` is registered"))
            else:
                print(_warn("Hermes is installed but `totalreclaw` plugin entry is missing"))
                issues += 1
        except Exception as err:
            print(_warn(f"Could not check Hermes plugin registration: {err}"))
    else:
        print(_info("Hermes not installed (skipping plugin-registration check)"))

    # --------------------------------------------------------------------
    # Check 7 — Relay reachable
    # --------------------------------------------------------------------
    # 2.3.3-rc.1 — single-source-of-truth default URL resolution.
    # ``_default_relay_url`` already consults ``TOTALRECLAW_SERVER_URL``
    # and falls back to the build-time-injected default in ``relay.py``,
    # so this stays correct whether the wheel is RC (staging) or stable
    # (production) without duplicating the literal here.
    from totalreclaw.relay import _default_relay_url

    resolved_relay = relay_url or _default_relay_url()
    try:
        import httpx

        with httpx.Client(timeout=5.0) as client:
            resp = client.get(f"{resolved_relay.rstrip('/')}/health")
            if 200 <= resp.status_code < 500:
                print(_ok(f"Relay reachable at {resolved_relay} (HTTP {resp.status_code})"))
            else:
                print(_warn(f"Relay at {resolved_relay} returned HTTP {resp.status_code}"))
                issues += 1
    except Exception as err:
        print(_warn(f"Could not reach relay at {resolved_relay}: {err}"))

    # --------------------------------------------------------------------
    # Check 8 — RC-gated QA bug-report tool (2.3.1rc3+)
    # --------------------------------------------------------------------
    #
    # Reports whether the installed package version is a pre-release RC
    # that exposes `totalreclaw_report_qa_bug`. Useful for anyone running
    # QA scripts who wants to confirm the tool is / isn't available before
    # asking the agent to file a bug.
    try:
        from totalreclaw import __version__ as _pkg_version
        from totalreclaw.hermes.qa_bug_report import is_rc_build

        if is_rc_build(_pkg_version):
            token_set = bool(
                os.environ.get("TOTALRECLAW_QA_GITHUB_TOKEN")
                or os.environ.get("GITHUB_TOKEN")
            )
            if token_set:
                print(_ok(
                    f"RC build {_pkg_version} — `totalreclaw_report_qa_bug` "
                    "tool is REGISTERED and GitHub token is set."
                ))
            else:
                print(_warn(
                    f"RC build {_pkg_version} — `totalreclaw_report_qa_bug` "
                    "tool is registered but no GitHub token is set in env."
                ))
                print(
                    "        Export TOTALRECLAW_QA_GITHUB_TOKEN (or GITHUB_TOKEN) "
                    "with `repo` scope to enable agent-filed bug reports."
                )
        else:
            print(_info(
                f"Stable build {_pkg_version} — `totalreclaw_report_qa_bug` "
                "tool is not registered (as expected)."
            ))
    except Exception as err:
        print(_warn(f"Could not check RC bug-report tool status: {err}"))

    # --------------------------------------------------------------------
    # Summary
    # --------------------------------------------------------------------
    print()
    if issues == 0:
        print(_ok(f"All checks passed. TotalReclaw is healthy."))
        return 0
    else:
        print(_warn(f"{issues} issue(s) found. See messages above for remediation."))
        return 1


def run_extraction_model(model: Optional[str]) -> int:
    """Print the effective extraction model as JSON; with ``model``, save it
    first (``default`` clears). Exit 2 when the setting cannot be written."""
    from totalreclaw import user_settings
    from totalreclaw.agent.llm_client import describe_extraction_model, detect_llm_config

    if model is not None:
        try:
            user_settings.set_extraction_model(model)
        except OSError as exc:
            sys.stderr.write(f"Could not save the setting: {exc}\n")
            return 2
    info = describe_extraction_model(detect_llm_config())
    info["setting"] = user_settings.get_extraction_model()
    print(json.dumps(info))
    return 0


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def main(argv: Optional[list[str]] = None) -> int:
    from totalreclaw.relay_login import logout_all

    try:
        return _run(argv)
    finally:
        logout_all()  # a one-shot command signs out


def _run(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="totalreclaw",
        description=(
            "TotalReclaw — End-to-end encrypted memory for AI agents (Python client). "
            "Run `totalreclaw setup` to initialise your encrypted vault or "
            "`totalreclaw doctor` to diagnose an existing install."
        ),
    )
    sub = parser.add_subparsers(dest="command")

    sp_setup = sub.add_parser(
        "setup",
        help=(
            "Interactive wizard to generate a NEW recovery phrase or restore an existing "
            "one. Writes credentials to ~/.totalreclaw/credentials.json and eagerly resolves "
            "the Smart Account address."
        ),
    )
    sp_setup.add_argument(
        "--credentials-path",
        type=Path,
        default=None,
        help="Override the credentials file location (default: ~/.totalreclaw/credentials.json).",
    )
    sp_setup.add_argument(
        "--emit-phrase",
        action="store_true",
        default=False,
        help=(
            "POWER-USER OPT-IN. Display the generated recovery phrase in the terminal "
            "(stderr). Default: silent-save."
        ),
    )
    sp_setup.add_argument(
        "--allow-non-tty",
        action="store_true",
        default=False,
        help=(
            "2.3.3 — override the agent-runtime safety gate. Required for piped or "
            "scripted invocation from a private user terminal (no agent involved). "
            "Default: refuse to run when stdin is non-TTY OR when agent-runtime env "
            "markers are present. NEVER use from an agent shell — use the "
            "totalreclaw_pair tool instead."
        ),
    )

    sp_doctor = sub.add_parser(
        "doctor",
        help=(
            "Health check — verifies credentials, mnemonic validity, Smart Account address, "
            "embedding-model cache, LLM provider keys, Hermes plugin registration, and relay "
            "reachability. Exits 0 if all pass, 1 on warnings, 2 if setup isn't started."
        ),
    )
    sp_doctor.add_argument(
        "--credentials-path",
        type=Path,
        default=None,
        help="Override the credentials file location.",
    )
    sp_doctor.add_argument(
        "--relay-url",
        type=str,
        default=None,
        help="Override the relay URL for the reachability check.",
    )

    # `activate-memory-provider` — make TotalReclaw the native Hermes
    # MemoryProvider (#351 §5.4). Installs the provider sidecar at the
    # discoverable path and sets `memory.provider: totalreclaw`. Hermes'
    # builtin local store keeps running beside it unless --exclusive is
    # passed. Pairing auto-runs this; the subcommand exists for
    # manual / recovery / existing-user-upgrade use. (The `hermes
    # activate-memory-provider` form referenced by older setup guides was never
    # a real command — that's why activation silently never happened.)
    sp_activate = sub.add_parser(
        "activate-memory-provider",
        help=(
            "Activate TotalReclaw as the native Hermes memory provider "
            "(installs the provider sidecar, sets memory.provider=totalreclaw; "
            "Hermes' built-in memory stays on). Idempotent."
        ),
    )
    sp_activate.add_argument(
        "--exclusive", action="store_true", default=False,
        help="Also turn Hermes' built-in memory off (memory_enabled / "
             "user_profile_enabled = false), so TotalReclaw is the only "
             "memory. Default: keep it on beside TotalReclaw.",
    )
    sp_activate.add_argument(
        "--hermes-home", type=Path, default=None,
        help="Override the Hermes home (default: $HERMES_HOME or ~/.hermes).",
    )
    sp_activate.add_argument(
        "--force", action="store_true", default=False,
        help="Overwrite a hand-edited sidecar (default: refuse). "
             "Surfaced because install_sidecar() raises with a 'Pass --force' "
             "hint; without this flag the hint was unreachable (#390).",
    )
    # `install-memory-provider` — tools-only: drop the sidecar WITHOUT making
    # TR the active provider or disabling the builtin (for users who keep
    # another provider active but want TR's tools available).
    sp_install = sub.add_parser(
        "install-memory-provider",
        help="Install the TotalReclaw provider sidecar WITHOUT activating it "
             "(tools-only; leaves the active provider + builtin untouched).",
    )
    sp_install.add_argument(
        "--hermes-home", type=Path, default=None,
        help="Override the Hermes home (default: $HERMES_HOME or ~/.hermes).",
    )
    sp_install.add_argument(
        "--force", action="store_true", default=False,
        help="Overwrite a hand-edited sidecar (default: refuse).",
    )
    # `memory-status` — JSON-print the active memory provider. Used by setup
    # guides to decide whether to activate. Stable JSON shape: {"provider": ...}.
    sp_mstatus = sub.add_parser(
        "memory-status",
        help="Print the active Hermes memory provider as JSON: {\"provider\": ...}.",
    )
    sp_mstatus.add_argument(
        "--hermes-home", type=Path, default=None,
        help="Override the Hermes home (default: $HERMES_HOME or ~/.hermes).",
    )

    # `extraction-model` — show or set the model that extracts memories.
    # Same setting as the `totalreclaw_set_extraction_model` agent tool
    # (~/.totalreclaw/settings.json); a running agent picks it up next turn.
    sp_xmodel = sub.add_parser(
        "extraction-model",
        help=(
            "Show the model TotalReclaw uses to extract memories (JSON), or set it: "
            "`totalreclaw extraction-model glm-5.3-flash`; `default` returns to "
            "automatic selection. No restart needed."
        ),
    )
    sp_xmodel.add_argument(
        "model", nargs="?", default=None,
        help="Model id on your chat provider, or `default` to reset.",
    )

    # `groups` — the owner's list of group chats. Same as /totalreclaw-groups
    # in a direct chat with the agent.
    sp_groups = sub.add_parser(
        "groups",
        help=(
            "Memory works in direct chats; groups need to be allowed by the owner. "
            "Lists the groups, or changes one: `totalreclaw groups allow 1`, `block 1`, "
            "`remove 1`, `allow jobs`, `block jobs`."
        ),
    )
    sp_groups.add_argument("action", nargs="*", help="list | allow <number> | block <number> | remove <number> | allow jobs | block jobs")

    args = parser.parse_args(argv)

    if args.command == "groups":
        from totalreclaw.chat_groups import owner_command
        from totalreclaw.hermes.cli import _is_agent_runtime

        # Hermes gives the shell of an agent the values of its chat.
        of_a_chat = any(os.environ.get(n) for n in ("HERMES_SESSION_KEY", "HERMES_SESSION_PLATFORM", "HERMES_KANBAN_TASK"))
        if args.action and args.action[0].lower() != "list" and (of_a_chat or _is_agent_runtime()):
            sys.stderr.write(
                "Only the owner can change this. Send /totalreclaw-groups in a direct chat with the agent, "
                "or run this command yourself in a terminal.\n")
            return 3
        print(owner_command(" ".join(args.action)))
        return 0

    if args.command == "setup":
        return run_setup(
            credentials_path=args.credentials_path,
            emit_phrase=getattr(args, "emit_phrase", False),
            allow_non_tty=getattr(args, "allow_non_tty", False),
        )
    if args.command == "doctor":
        return run_doctor(
            credentials_path=args.credentials_path,
            relay_url=args.relay_url,
        )

    if args.command == "activate-memory-provider":
        from totalreclaw.hermes.install_memory_provider import install_and_activate

        try:
            result = install_and_activate(
                hermes_home=getattr(args, "hermes_home", None),
                force=getattr(args, "force", False),
                exclusive=getattr(args, "exclusive", False),
            )
        except RuntimeError as exc:
            sys.stderr.write(f"{exc}\n")
            return 2
        print(
            f"TotalReclaw is now the active Hermes memory provider.\n"
            f"  sidecar:          {result['sidecar_path']}\n"
            f"  active provider:  {result['active_provider']}\n"
            f"  builtin disabled: {result['builtin_disabled']}\n"
            f"  builtin restored: {result['builtin_restored']}\n"
            f"Restart the gateway for the change to take effect."
        )
        return 0

    if args.command == "install-memory-provider":
        from totalreclaw.hermes.install_memory_provider import install_and_activate

        try:
            result = install_and_activate(
                hermes_home=getattr(args, "hermes_home", None),
                activate=False,
                force=getattr(args, "force", False),
            )
        except RuntimeError as exc:
            sys.stderr.write(f"{exc}\n")
            return 2
        print(
            f"TotalReclaw provider sidecar installed (tools-only, not activated).\n"
            f"  sidecar:         {result['sidecar_path']}\n"
            f"  active provider: {result['active_provider'] or 'unchanged'}\n"
            f"Run `totalreclaw activate-memory-provider` to make it the active provider."
        )
        return 0

    if args.command == "memory-status":
        import json as _json
        from totalreclaw.hermes.install_memory_provider import read_active_provider

        provider = read_active_provider(getattr(args, "hermes_home", None)) or "none"
        print(_json.dumps({"provider": provider}))
        return 0

    if args.command == "extraction-model":
        return run_extraction_model(getattr(args, "model", None))

    # No subcommand — check whether setup has been done, then nudge accordingly.
    if not CANONICAL_CREDENTIALS_PATH.exists():
        print(
            "TotalReclaw is not set up yet. Run `totalreclaw setup` to create a recovery "
            "phrase and initialise your encrypted vault.\n"
        )
    else:
        print(
            f"TotalReclaw is configured at {CANONICAL_CREDENTIALS_PATH}. "
            "Run `totalreclaw doctor` to verify everything is healthy.\n"
        )
    parser.print_help()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
