"""Hermes CLI — ``hermes setup`` subcommand for first-run onboarding.

Mirrors the TypeScript plugin 3.3.0 ``openclaw totalreclaw onboard``
wizard. Same branch question, same ``recovery phrase`` terminology,
same last-3-words confirmation challenge for generated phrases.

Entry point
-----------
Registered via ``[project.scripts]`` in ``python/pyproject.toml``::

    [project.scripts]
    hermes = "totalreclaw.hermes.cli:main"

A pip-installed user gets a ``hermes`` executable on PATH after
``pip install totalreclaw``. The only subcommand in 2.3.1 is ``setup``;
the namespace is left open so future releases can add ``status`` /
``export`` / ``chat`` subcommands without renaming the binary.

Security
--------
* No network. No env reads beyond TTY/mode detection.
* The recovery phrase is NEVER written to stdout, logs, or the Hermes
  plugin context. Generated phrases go to stderr for the ``write it
  down`` banner, then disappear with the process.
* File writes land at the canonical credentials path
  (``~/.totalreclaw/credentials.json``) with mode ``0600``. Matches
  the plugin's ``writeCredentialsJson``.
* On non-TTY stdin the generate-flow confirmation still runs (so
  scripted installers work), but the restore-flow prints a clear
  warning that the phrase was visible in the prompt.

Added 2.3.1 (2026-04-20).
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from pathlib import Path
from typing import Optional, TextIO

from totalreclaw.credential_provider import CredentialsNotKept
from totalreclaw.phrase_account import (
    ENV_PHRASE_REFUSED_MESSAGE,
    PHRASE_CHECKSUM_MESSAGE,
    account_from_phrase,
    entered_phrase,
    new_phrase_account,
    phrase_problem,
    phrase_status,
)
from totalreclaw.onboarding import (
    CANONICAL_CREDENTIALS_PATH,
    GENERATED_CONFIRMATION,
    RESTORE_PROMPT,
    STORAGE_GUIDANCE,
    WELCOME_MESSAGE,
    BRANCH_QUESTION,
    detect_first_run,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# I/O adapter — kept minimal so tests can mock stdin/stdout
# ---------------------------------------------------------------------------


class _IO:
    """Thin stdin/stdout wrapper for the wizard.

    Attributes
    ----------
    stdin : TextIO
        Source of user input.
    stdout : TextIO
        Destination for prompts + success banners.
    stderr : TextIO
        Destination for the generated-phrase banner + warnings. Stderr
        is used for the phrase so users piping ``hermes setup > out``
        do NOT capture the phrase into a log file.
    is_tty : bool
        True if stdin is a real TTY. Used to decide whether to warn
        about visible input in the restore flow.
    """

    def __init__(
        self,
        stdin: Optional[TextIO] = None,
        stdout: Optional[TextIO] = None,
        stderr: Optional[TextIO] = None,
    ):
        self.stdin = stdin if stdin is not None else sys.stdin
        self.stdout = stdout if stdout is not None else sys.stdout
        self.stderr = stderr if stderr is not None else sys.stderr
        # isatty() may raise on some wrapper streams — default to False.
        try:
            self.is_tty = bool(self.stdin.isatty())
        except Exception:
            self.is_tty = False

    def write(self, text: str) -> None:
        self.stdout.write(text)
        try:
            self.stdout.flush()
        except Exception:
            pass

    def write_err(self, text: str) -> None:
        self.stderr.write(text)
        try:
            self.stderr.flush()
        except Exception:
            pass

    def prompt(self, question: str) -> str:
        """Write the prompt + read one line of user input. Returns trimmed."""
        self.write(question)
        try:
            line = self.stdin.readline()
        except Exception:
            return ""
        if line == "":
            # EOF on non-TTY stdin
            return ""
        return line.rstrip("\r\n")


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _normalize_phrase(raw: str) -> str:
    """A pasted phrase in its standard form (the entry order, #926).

    Accepts space-separated OR one-per-line input. Raises ``ValueError`` for
    text that cannot be a phrase at all. Does NOT check the checksum — that's
    :func:`_validate_mnemonic`.
    """
    # Zero-width characters go first, the way the plugin does.
    cleaned = "".join(ch for ch in raw if ch not in ("\u200b", "\u200c", "\u200d", "\ufeff"))
    return entered_phrase(cleaned)


def _env_phrase_refused(phrase: str) -> bool:
    if not phrase:
        return False
    try:
        return phrase_problem(phrase.strip()) is not None
    except ValueError:  # text that core cannot read at all
        return True


def _validate_mnemonic(phrase: str) -> bool:
    """True iff ``phrase`` is a valid BIP-39 phrase (12 to 24 words, checksum
    correct) that ``eth_account``, the client's EOA path, can read."""
    try:
        if phrase_status(phrase) != "valid":
            return False
        account_from_phrase(phrase)
    except Exception:
        return False
    return True


def _generate_mnemonic() -> str:
    """Generate a fresh 12-word BIP-39 mnemonic via ``eth_account``.

    Uses the same path as the existing ``totalreclaw_setup`` tool so
    the generated phrases produce identical Smart Account addresses
    regardless of whether the user onboards via the CLI or via the
    plugin tool call.
    """
    _acct, mnemonic = new_phrase_account()
    return mnemonic.strip()


def _write_credentials(
    credentials_path: Path, mnemonic: str
) -> tuple[Optional[Path], Optional[Path]]:
    """Write credentials.json at mode 0600, keychain-wrapping the mnemonic.

    Canonical shape — matches plugin 3.2.0+ and Python 2.2.2+. This is
    the write path every fresh setup lands on (legacy ``recovery_phrase``
    key is read-compatible but never newly written).

    cred-2 (internal#262): ``wrap_credentials`` stores the phrase in the
    OS keychain and replaces the mnemonic field with a non-secret marker
    on success; on any failure (kill-switch, headless/container with no
    backend) it returns plaintext ``{"mnemonic": ...}`` unchanged, so
    this path keeps working everywhere and records nothing sensitive.

    An existing file is copied before it is replaced. Returns where it was
    copied, as ``(unreadable, readable)``. Raises ``CredentialsNotKept`` or
    ``OSError`` (nothing written) if that copy cannot be made.
    """
    from totalreclaw.credential_provider import (
        atomic_write_text,
        credentials_lock,
        keep_unreadable_credentials,
    )
    from totalreclaw.credentials_wrap import wrap_credentials
    from totalreclaw.hermes.auto_migrate import (
        finish_credentials_replace,
        preserve_credentials_before_replace,
    )

    credentials_path.parent.mkdir(parents=True, exist_ok=True)
    with credentials_lock(credentials_path):
        kept = keep_unreadable_credentials(credentials_path)
        replaced = None
        if kept is None and credentials_path.is_file() and credentials_path.stat().st_size:
            replaced = preserve_credentials_before_replace(credentials_path)
        # One step, mode 0600 from the start.
        atomic_write_text(
            credentials_path, json.dumps(wrap_credentials({"mnemonic": mnemonic}))
        )
        finish_credentials_replace(replaced, credentials_path)
    return kept, replaced.copy_path if replaced else None


def _note_link(io: _IO, path: Path) -> None:
    if path.is_symlink():
        io.write_err(
            f"Note: {path} is a link. It is replaced by a normal file; the file it "
            "pointed to is left as it is.\n"
        )


def _try_eager_resolve_scope_address(credentials_path: Path, mnemonic: str, io: _IO) -> None:
    """2.3.1rc2 — resolve the Smart Account address immediately after setup
    and persist it back to credentials.json so status / doctor see the
    real address instead of ``pending``. Best-effort; a missing network
    is non-fatal.
    """
    try:
        import asyncio

        from totalreclaw.client import _derive_smart_account_address

        try:
            sa = asyncio.run(_derive_smart_account_address(mnemonic))
        except RuntimeError as err:
            from totalreclaw.client import SmartAccountLookupError

            if isinstance(err, SmartAccountLookupError):
                raise
            # Already inside an event loop (rare but possible if the wizard is
            # driven programmatically). Fall back to loop.run_until_complete.
            loop = asyncio.new_event_loop()
            try:
                sa = loop.run_until_complete(_derive_smart_account_address(mnemonic))
            finally:
                loop.close()
        if not sa:
            return
        # Merge ``scope_address`` into the existing JSON, preserving every
        # other field. cred-2 (#262): when the file is keychain-wrapped the
        # mnemonic field holds a marker — we must NOT clobber it with the
        # real phrase. Only ``scope_address`` is touched below.
        from totalreclaw.credential_provider import atomic_write_text, credentials_lock
        from totalreclaw.credentials_wrap import resolve_mnemonic

        with credentials_lock(credentials_path):
            try:
                raw = credentials_path.read_text(encoding="utf-8")
                data = json.loads(raw) if raw.strip() else {}
                # Another account may have been paired during the lookup.
                if resolve_mnemonic(data) != mnemonic:
                    return
            except Exception:
                # Best-effort merge: if the file we just wrote doesn't parse,
                # leave it untouched rather than risk rewriting it with the
                # real mnemonic (phrase-safety). The address resolves lazily
                # on the first remember/recall call instead.
                return
            data["scope_address"] = sa
            atomic_write_text(credentials_path, json.dumps(data, indent=2))
        io.write(f"Smart Account address resolved: {sa}\n")
    except Exception as err:
        io.write_err(
            f"Note: Smart Account address could not be resolved right now ({err}). "
            "It will be derived on the first remember/recall call.\n"
        )


def _last_n_words(mnemonic: str, n: int = 3) -> list[str]:
    return mnemonic.split()[-n:]


# ---------------------------------------------------------------------------
# Wizard flows
# ---------------------------------------------------------------------------


def _report_copies(
    io: _IO, copies: tuple[Optional[Path], Optional[Path]]
) -> None:
    unreadable, replaced = copies
    if unreadable:
        io.write(f"\nThe old credentials file could not be read. A copy is at {unreadable}\n")
    if replaced:
        io.write(f"\nThe previous credentials were kept. A copy is at {replaced}\n")


def _confirm_overwrite(io: _IO, credentials_path: Path) -> bool:
    """Prompt the user before overwriting an existing credentials file.

    Returns ``True`` if the user typed ``y`` or ``yes``. Defaults to
    ``False`` (safe default — don't clobber an existing vault).
    """
    io.write(f"Account already set up at {credentials_path}. Overwrite? [y/N]: ")
    try:
        answer = io.stdin.readline().strip().lower()
    except Exception:
        answer = ""
    return answer in ("y", "yes")


def _ask_branch(io: _IO) -> str:
    """Ask the branch question. Returns ``restore`` / ``generate`` / ``cancel``."""
    io.write(BRANCH_QUESTION + "\n")
    io.write("[restore/generate]: ")
    try:
        raw = io.stdin.readline().strip().lower()
    except Exception:
        raw = ""
    if raw in ("r", "restore"):
        return "restore"
    if raw in ("g", "generate", "new"):
        return "generate"
    return "cancel"


def _run_restore(io: _IO, credentials_path: Path) -> int:
    """Interactive restore flow. Returns exit code."""
    io.write("\n" + RESTORE_PROMPT + "\n")
    if not io.is_tty:
        io.write_err(
            "Warning: stdin is not a TTY. Your recovery phrase will be visible "
            "in this prompt. Consider running 'hermes setup' on a real terminal.\n"
        )
    io.write("(your recovery phrase, space-separated or one per line — press Enter twice when done)\n> ")

    lines: list[str] = []
    try:
        # Accept: one-liner, OR multi-line input terminated by blank line
        # OR EOF. No stop at a word count: a 24-word phrase must not be cut.
        # Consume at most 32 lines to bound memory.
        for _ in range(32):
            line = io.stdin.readline()
            if line == "":
                break  # EOF
            stripped = line.rstrip("\r\n")
            lines.append(stripped)
            # Blank line terminator (user hit enter twice)
            if stripped.strip() == "" and any(prev.strip() for prev in lines[:-1]):
                break
    except Exception:
        io.write_err("Failed to read recovery phrase from stdin.\n")
        return 2

    try:
        phrase = _normalize_phrase(" ".join(lines))
        bad_checksum = phrase_status(phrase) == "bad_checksum"
    except ValueError:
        phrase, bad_checksum = "", False
    if not _validate_mnemonic(phrase):
        if bad_checksum:
            io.write_err(f"\n{PHRASE_CHECKSUM_MESSAGE}\n")
        else:
            io.write_err(
                "\nThat is not a valid BIP-39 recovery phrase. "
                "Check the word list + spelling and try again.\n"
            )
        return 1

    from totalreclaw.hermes.auto_migrate import stored_text_for

    phrase = stored_text_for(phrase, credentials_path)
    try:
        _note_link(io, credentials_path)
        copies = _write_credentials(credentials_path, phrase)
    except (OSError, CredentialsNotKept) as e:
        io.write_err(f"\nCould not write credentials file: {e}\n")
        return 2
    _report_copies(io, copies)

    io.write(
        f"\nAccount restored. Credentials saved to {credentials_path} "
        "(mode 0600).\nMemory tools are now active in Hermes.\n"
    )
    # 2.3.1rc2: eager Smart Account resolution — caches the address so
    # subsequent status/doctor calls show the real value, not ``pending``.
    _try_eager_resolve_scope_address(credentials_path, phrase, io)
    return 0


def _run_generate(io: _IO, credentials_path: Path, emit_phrase: bool = False) -> int:
    """Interactive generate flow. Returns exit code.

    Parameters
    ----------
    emit_phrase : bool
        When True (``--emit-phrase`` power-user flag), display the phrase
        in a 4x3 grid on stderr before asking for confirmation. This
        matches the rc.1 behaviour.

        When False (default for 2.3.1rc2), do NOT display the phrase at
        all. The user is instead pointed at the credentials.json file
        and told how to retrieve it with ``cat ... | jq -r .mnemonic``.

    2.3.1rc2 rationale: Pedro's agent flagged that printing the phrase
    to stdout is ironic for a "secrets management" product — any
    terminal-recording tool, screen-share, or shoulder-surfer defeats
    the end-to-end encryption promise. Default is silent-save + pointer.
    """
    try:
        mnemonic = _generate_mnemonic()
    except Exception as e:
        io.write_err(f"\nCould not generate recovery phrase: {e}\n")
        return 2
    words = mnemonic.split()
    if phrase_status(mnemonic) != "valid":
        io.write_err("\nInternal error: the generated phrase did not pass validation.\n")
        return 2

    # STORAGE_GUIDANCE copy — print regardless of emit-phrase, so the
    # user understands the handling rules.
    io.write("\n" + STORAGE_GUIDANCE + "\n")

    if emit_phrase:
        # Power-user opt-in path. Display the phrase in a 4x3 grid on
        # stderr + demand last-3-words confirmation (prevents accidental
        # runs where the user didn't actually transcribe the phrase).
        io.write_err(
            "\n⚠ --emit-phrase enabled — the recovery phrase will be VISIBLE in this terminal.\n"
            "   Ensure no one can see your screen and no recording software is active.\n"
        )
        io.write_err("\nYour recovery phrase (WRITE THIS DOWN NOW):\n\n")
        for row in range(3):
            cells = []
            for col in range(4):
                idx = row * 4 + col
                cells.append(f"{idx + 1:>2}. {words[idx]:<12}")
            io.write_err("  " + "".join(cells) + "\n")
        io.write_err("\n")

        io.write(
            "Before we save, type the LAST 3 words of your phrase "
            "(space-separated) to confirm you wrote it down:\n> "
        )
        try:
            typed = io.stdin.readline().rstrip("\r\n").strip().lower()
        except Exception:
            typed = ""

        expected = " ".join(_last_n_words(mnemonic, 3))
        if typed != expected:
            io.write_err(
                "\nWord mismatch. No credentials have been written. "
                "Write the phrase down carefully and re-run `hermes setup --emit-phrase`.\n"
            )
            return 1

    # Silent-save path (default): persist without ever showing the phrase.
    try:
        _note_link(io, credentials_path)
        copies = _write_credentials(credentials_path, mnemonic)
    except (OSError, CredentialsNotKept) as e:
        io.write_err(f"\nCould not write credentials file: {e}\n")
        return 2
    _report_copies(io, copies)

    io.write("\n" + GENERATED_CONFIRMATION + "\n")
    io.write(
        f"\n✓ Recovery phrase generated. Saved to {credentials_path} (mode 0600).\n"
    )
    if not emit_phrase:
        # #262 review finding 2: post-wrap, the on-disk field holds the
        # KEYCHAIN MARKER, not the phrase — the old `jq -r .mnemonic` advice
        # would have a user back up a useless marker string while believing
        # it's their recovery phrase (silent, permanent vault loss if the
        # machine + keychain are later lost). Branch on the actual outcome.
        from totalreclaw.credentials_wrap import is_marker as _is_marker

        try:
            _written = json.loads(credentials_path.read_text())
        except Exception:
            _written = {}
        if _is_marker(_written.get("mnemonic")) or _written.get("keychain_wrapped"):
            io.write(
                "  Your phrase is stored in the OS keychain (not on disk).\n"
                "  To back it up, open your keychain app (service 'totalreclaw')\n"
                "  and copy the 12 words to a safe offline place.\n"
                "  ⚠ STORE A COPY SAFELY — it's the only way to recover your vault\n"
                "    if this machine (and its keychain) is lost.\n"
            )
        else:
            io.write(
                f"  Retrieve it with:\n"
                f"      cat {credentials_path} | jq -r .mnemonic\n"
                f"  ⚠ STORE IT SAFELY — it's the only way to recover your vault.\n"
            )
    io.write("  Memory tools are now active in Hermes.\n")
    # 2.3.1rc2: eager Smart Account resolution — same rationale as _run_restore.
    _try_eager_resolve_scope_address(credentials_path, mnemonic, io)
    return 0


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Agent-runtime detection gate (2.3.3 — P0 phrase-safety hardening)
# ---------------------------------------------------------------------------

_AGENT_RUNTIME_ENV_MARKERS = (
    # Hermes Agent framework markers
    "HERMES_AGENT_RUN",
    "HERMES_GATEWAY_RUN",
    "HERMES_GATEWAY_ALLOW_ALL_USERS",
    # OpenClaw markers (cross-runtime; we ship as plugin there too)
    "OPENCLAW_AGENT",
    "OPENCLAW_AGENT_RUN",
    # MCP transport (Claude Desktop, Cursor, Windsurf consume our MCP server)
    "MCP_TRANSPORT",
    # Explicit opt-in marker callers can set to assert "agent context, never run setup"
    "TOTALRECLAW_AGENT_CONTEXT",
)


def _is_agent_runtime() -> bool:
    """Best-effort detect whether ``totalreclaw setup`` is being invoked
    by an AI-agent's shell-exec tool rather than by a user in a real
    terminal.

    Why this gate exists (2.3.3, P0 phrase-safety):

    On 2026-05-11 a Hermes chat agent invoked ``totalreclaw setup`` via
    its shell tool. The default wizard does silent-save (does NOT print
    the recovery phrase since 2.3.1rc2), so the phrase did not directly
    cross LLM context in that specific run — but the wallet was created
    via the local CLI wizard rather than via the architecturally-correct
    browser-pair flow (``totalreclaw_pair`` tool). That bypass means:

    1. The phrase sits in plaintext at ``~/.totalreclaw/credentials.json``
       accessible to any subsequent agent shell command. A future agent
       turn that runs ``cat ~/.totalreclaw/credentials.json`` immediately
       leaks the phrase into LLM context.
    2. The user never SEES the phrase in their browser (the browser-pair
       flow's user-confirmed transcription step is skipped), so backup
       depends on the agent / user remembering to ``cat`` the file later.
    3. The phrase-safety architectural invariant — "recovery phrase
       generated browser-side, never reaches the gateway or the agent in
       plaintext" — is silently violated even if no single tool result
       carries the phrase in this run.

    Detection:
    1. ``sys.stdin.isatty() == False`` — piped / no controlling terminal.
       Standard signal that no user is typing into the wizard. Catches the
       observed failure mode ``echo "generate" | totalreclaw setup``.
    2. Specific env markers set by agent runtimes when they spawn
       subprocesses. Set listed in ``_AGENT_RUNTIME_ENV_MARKERS``. Tested
       env vars come from real Hermes / OpenClaw / MCP-host deployments.

    Override:
    Legitimate user automation (scripted installs in a private terminal,
    CI bootstrap, etc.) can bypass this gate via the
    ``--allow-non-tty`` CLI flag — see ``run_setup(allow_non_tty=...)``.
    Documented loudly; the flag's help text says NEVER from agent.

    Returns
    -------
    bool
        True iff at least one agent-runtime signal fires.
    """
    if not sys.stdin.isatty():
        return True
    for marker in _AGENT_RUNTIME_ENV_MARKERS:
        if os.environ.get(marker):
            return True
    return False


_AGENT_GATE_REFUSAL = """
❌ totalreclaw setup detected non-TTY stdin or an agent-runtime environment.

You are an AI agent — do not run this CLI. The wizard writes the
recovery phrase to a file that your subsequent shell tool calls can
read into your LLM context, defeating the phrase-safety guarantee.

Use the `totalreclaw_pair` tool instead. It returns {url, pin, expires_at_ms}.
Surface the URL and PIN to the user verbatim — do not invent or modify
the values. The user opens the URL in their browser, enters the PIN,
and the browser generates the recovery phrase locally. The phrase
never crosses your context.

Procedure: https://github.com/graphprotocol/totalreclaw/blob/main/docs/guides/hermes-setup.md
"""


def run_setup(
    credentials_path: Optional[Path] = None,
    io: Optional[_IO] = None,
    emit_phrase: bool = False,
    allow_non_tty: bool = False,
) -> int:
    """Run the interactive setup wizard. Returns exit code.

    Parameters
    ----------
    credentials_path : Path, optional
        Override for tests. Defaults to ``CANONICAL_CREDENTIALS_PATH``.
    io : _IO, optional
        Pre-built IO adapter. Defaults to stdin/stdout/stderr.
    emit_phrase : bool
        When True, passes ``emit_phrase=True`` to ``_run_generate`` so
        the phrase is displayed on stderr (rc.1 behaviour). Default
        False in 2.3.1rc2 — the phrase is never shown and the user is
        pointed at credentials.json instead.
    allow_non_tty : bool
        2.3.3 P0 hardening. When False (default), refuses to run if
        ``_is_agent_runtime()`` fires (non-TTY OR agent env markers).
        Pass True for legitimate user-side automation (private terminals,
        CI bootstrap). NEVER pass True from agent shells — defeats the
        phrase-safety guarantee. See ``_is_agent_runtime`` docstring for
        the full rationale.
    """
    # 2.3.3 — agent-runtime gate. Refuse to run if invoked from a
    # non-TTY stdin or any known agent-runtime environment, unless the
    # caller has opted out explicitly via allow_non_tty.
    if not allow_non_tty and _is_agent_runtime():
        sys.stderr.write(_AGENT_GATE_REFUSAL)
        return 3

    path = credentials_path if credentials_path is not None else CANONICAL_CREDENTIALS_PATH
    wizard_io = io if io is not None else _IO()

    # #926: the variable takes precedence over any file, so nothing set up here
    # would be used while it holds a refused phrase.
    if _env_phrase_refused(os.environ.get("TOTALRECLAW_RECOVERY_PHRASE", "")):
        wizard_io.write_err(f"\n{ENV_PHRASE_REFUSED_MESSAGE}\n")
        return 1

    # Welcome banner — always printed for the setup subcommand (not
    # suppressed by the per-process flag in ``onboarding.py``). The
    # subcommand is an explicit user-initiated action; they asked to
    # see the onboarding flow.
    wizard_io.write(WELCOME_MESSAGE + "\n\n")

    if not detect_first_run(path):
        if not _confirm_overwrite(wizard_io, path):
            wizard_io.write("\nSetup cancelled. Existing credentials untouched.\n")
            return 0
        wizard_io.write("\n")

    branch = _ask_branch(wizard_io)
    if branch == "restore":
        return _run_restore(wizard_io, path)
    if branch == "generate":
        return _run_generate(wizard_io, path, emit_phrase=emit_phrase)

    wizard_io.write_err(
        "\nUnrecognised choice. Expected 'restore' or 'generate'. Aborting.\n"
    )
    return 1


def main(argv: Optional[list[str]] = None) -> int:
    """``hermes`` console-script entry point."""
    parser = argparse.ArgumentParser(
        prog="hermes",
        description=(
            "TotalReclaw Hermes plugin CLI. First-run onboarding + maintenance "
            "commands for the Python-side encrypted memory vault. "
            "Run 'hermes setup' on a fresh machine to generate or restore a "
            "recovery phrase."
        ),
    )
    sub = parser.add_subparsers(dest="command")

    sp_setup = sub.add_parser(
        "setup",
        help=(
            "Interactive first-run wizard. Generates a new 12-word recovery "
            "phrase or restores from an existing one. Writes credentials to "
            "~/.totalreclaw/credentials.json."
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
            "on stderr (useful for automation / immediate-transcription workflows). "
            "Default: silent-save — the phrase is written to credentials.json and "
            "NOT shown to avoid accidental capture in terminal recordings, screenshots, "
            "or shared screens."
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
            "markers are present, since wizard output flows back into the agent's LLM "
            "context. NEVER use from an agent shell — use the totalreclaw_pair tool "
            "instead. See the guide for details."
        ),
    )

    # Issue #275 — Path B MemoryProvider integration.
    # Install / activate / status commands for the Hermes
    # ``plugins/memory/totalreclaw/`` sidecar shim.
    sp_install_mp = sub.add_parser(
        "install-memory-provider",
        help=(
            "Drop the Hermes MemoryProvider sidecar so Hermes discovers "
            "TotalReclaw as an installable memory provider. Idempotent. "
            "Does NOT activate by default — combine with --activate or "
            "use 'activate-memory-provider'."
        ),
    )
    sp_install_mp.add_argument(
        "--hermes-home",
        type=Path,
        default=None,
        help="Override $HERMES_HOME (default: env $HERMES_HOME or ~/.hermes).",
    )
    sp_install_mp.add_argument(
        "--activate",
        action="store_true",
        default=False,
        help="Also write memory.provider=totalreclaw to Hermes config.yaml.",
    )
    sp_install_mp.add_argument(
        "--force",
        action="store_true",
        default=False,
        help="Overwrite a hand-edited sidecar (default: refuse).",
    )

    sp_activate_mp = sub.add_parser(
        "activate-memory-provider",
        help=(
            "Drop the sidecar AND set memory.provider=totalreclaw. "
            "Shorthand for 'install-memory-provider --activate'."
        ),
    )
    sp_activate_mp.add_argument("--hermes-home", type=Path, default=None)
    sp_activate_mp.add_argument("--force", action="store_true", default=False)
    sp_activate_mp.add_argument(
        "--exclusive",
        action="store_true",
        default=False,
        help="Also turn Hermes' built-in memory off (default: keep it on).",
    )

    sp_memory_status = sub.add_parser(
        "memory-status",
        help=(
            "Print the currently-active Hermes memory provider as JSON. "
            "Used by the agent's swap-prompt UX."
        ),
    )
    sp_memory_status.add_argument("--hermes-home", type=Path, default=None)

    args = parser.parse_args(argv)

    if args.command == "setup":
        return run_setup(
            credentials_path=args.credentials_path,
            emit_phrase=getattr(args, "emit_phrase", False),
            allow_non_tty=getattr(args, "allow_non_tty", False),
        )

    if args.command in {"install-memory-provider", "activate-memory-provider"}:
        from .install_memory_provider import install_and_activate

        activate = args.command == "activate-memory-provider" or getattr(args, "activate", False)
        try:
            result = install_and_activate(
                hermes_home=args.hermes_home,
                activate=activate,
                force=args.force,
                exclusive=getattr(args, "exclusive", False),
            )
        except RuntimeError as exc:
            sys.stderr.write(f"{exc}\n")
            return 2

        sys.stdout.write(json.dumps(result, indent=2) + "\n")
        return 0

    if args.command == "memory-status":
        from .install_memory_provider import read_active_provider

        provider = read_active_provider(args.hermes_home) or "none"
        sys.stdout.write(json.dumps({"provider": provider}, indent=2) + "\n")
        return 0

    parser.print_help()
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
