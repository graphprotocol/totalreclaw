"""Keep the recovery phrase out of error messages (#926).

Every call that receives the phrase goes through this module. A library's own
exception can carry its input, so each error raised here has a fixed text and
no other exception attached. It is raised outside the ``except`` block on
purpose: ``from None`` alone leaves the old error in ``__context__``.
"""
from __future__ import annotations

import unicodedata
from dataclasses import dataclass
from typing import Any, Callable, Optional, Tuple, TypeVar

import totalreclaw_core

DERIVATION_PATH = "m/44'/60'/0'/0/0"

INVALID_PHRASE_MESSAGE = (
    "This recovery phrase cannot be read. Check for a wrong word or a wrong "
    "checksum. The words need single spaces between them."
)
GENERATION_FAILED_MESSAGE = "Could not generate a recovery phrase."

# The texts of spec #926 §4.0 to §4.2, the same as in the MCP server.
PHRASE_CHECKSUM_MESSAGE = (
    "This recovery phrase is not a valid BIP-39 phrase: its checksum is wrong. It may "
    "contain a typo, or it may have been made up rather than generated. TotalReclaw "
    "cannot use it. Check the words against your written copy, or create a new phrase "
    "with your app's setup or pairing step."
)
NON_CANONICAL_MESSAGE = (
    "Your recovery phrase is stored with extra spaces, tabs or line breaks between the "
    "words, and this app cannot read it in that form. Keep an exact copy of the old "
    "text first. Write it with single spaces between the words, or pair again."
)
NON_CANONICAL_WARNING = (
    "Your recovery phrase is not stored in its standard form: it has extra or unusual "
    "spacing, or look-alike characters. It still opens your vault. Keep an exact copy "
    "of this text, and do not replace it with a retyped version."
)
ENV_PHRASE_REFUSED_MESSAGE = (
    "TOTALRECLAW_RECOVERY_PHRASE is set to a phrase TotalReclaw cannot use, and it takes "
    "precedence over any pairing. Remove that variable from Hermes's environment and "
    "restart it, then pair."
)
NOT_CONFIGURED_MESSAGE = (
    "TotalReclaw not configured. Call totalreclaw_pair to set up — browser-side crypto "
    "keeps the phrase out of this chat."
)


DAMAGED_BUNDLE_MESSAGE = (
    "The stored key bundle is damaged or of a kind TotalReclaw cannot use. "
    "Nothing was changed."
)


@dataclass(frozen=True)
class RefusedPhrase:
    """A stored phrase or key bundle that was refused at start. The account
    exists."""

    message: str
    from_env: bool

    def tool_message(self) -> str:
        """What a tool answers, with the next step (the MCP server's texts)."""
        if self.from_env:
            next_step = (
                "TOTALRECLAW_RECOVERY_PHRASE takes precedence over any pairing: the user "
                "must remove TOTALRECLAW_RECOVERY_PHRASE from Hermes's environment and "
                "restart it. Do not call totalreclaw_pair until then."
            )
        else:
            next_step = (
                "The user can pair a valid phrase: call totalreclaw_pair with replace=true "
                "only if the user asks; the pairing page makes the user confirm it. Do not "
                "move, rename or delete the credentials file."
            )
        return f"{self.message} Tell the user this plainly. {next_step}"


def refused_phrase_of(state: Any) -> Optional[RefusedPhrase]:
    """``state.refused_phrase`` if it is one. Safe for any state object."""
    refused = getattr(state, "refused_phrase", None)
    return refused if isinstance(refused, RefusedPhrase) else None


def not_configured_message(state: Any) -> str:
    """The error of a tool that needs an account and has none."""
    refused = refused_phrase_of(state)
    return refused.tool_message() if refused else NOT_CONFIGURED_MESSAGE

_T = TypeVar("_T")


def phrase_status(phrase: str) -> str:
    """Core's status of ``phrase``: ``valid``, ``non_canonical_whitespace``,
    ``bad_checksum`` or ``invalid``. Pass exactly the string you derive from."""
    return call_core(totalreclaw_core.phrase_status, phrase)


def entered_phrase(text: str) -> str:
    """The entry order, for a phrase a person types, pastes or sends now:
    U+FEFF is a space, then NFKD, lower case and single spaces. Never use it on
    a stored phrase: a stored phrase derives from its own text."""
    lowered = unicodedata.normalize("NFKD", text.replace("\ufeff", " ")).lower()
    return call_core(totalreclaw_core.canonical_phrase, lowered)


def phrase_problem(phrase: str) -> Optional[str]:
    """Why a stored phrase must be refused, as a fixed message, or ``None``.

    ``phrase`` is the trimmed string the caller derives from. Besides a wrong
    checksum, this refuses a form that ``eth_account`` cannot read: after NFKD
    it must have single spaces between the words. ``None`` also for a phrase
    that is invalid in another way; the caller fails on it as before.
    """
    status = phrase_status(phrase)
    if status == "bad_checksum":
        return PHRASE_CHECKSUM_MESSAGE
    if status == "invalid":
        return None
    if unicodedata.normalize("NFKD", phrase) != call_core(totalreclaw_core.canonical_phrase, phrase):
        return NON_CANONICAL_MESSAGE
    return None


def kept_text(stored: str, phrase: str) -> str:
    """``stored`` if it can be used and its standard form is that of ``phrase``,
    else ``phrase``.

    A stored text in an unusual form derives its own vault keys, so entering the
    same phrase again must not write the standard form over it (#926).
    """
    stored = stored.strip()
    try:
        if (
            stored
            and phrase_status(stored) != "invalid"
            and phrase_problem(stored) is None
            and entered_phrase(stored) == entered_phrase(phrase)
        ):
            return stored
    except ValueError:  # a text core cannot read
        pass
    return phrase


def account_from_phrase(phrase: str) -> Any:
    """The ``LocalAccount`` that ``eth_account`` derives from ``phrase``.

    ``phrase`` is passed on as given; callers trim it first.
    """
    from eth_account import Account

    Account.enable_unaudited_hdwallet_features()
    try:
        return Account.from_mnemonic(phrase, account_path=DERIVATION_PATH)
    except Exception:
        pass
    raise ValueError(phrase_problem(phrase) or INVALID_PHRASE_MESSAGE) from None


def new_phrase_account() -> Tuple[Any, str]:
    """A new ``(account, phrase)`` pair from ``eth_account``."""
    from eth_account import Account

    Account.enable_unaudited_hdwallet_features()
    try:
        return Account.create_with_mnemonic()
    except Exception:
        pass
    raise ValueError(GENERATION_FAILED_MESSAGE) from None


def call_core(function: Callable[..., _T], phrase: str, *args: Any) -> _T:
    """Call a ``totalreclaw_core`` function whose first argument is the phrase.

    Core's own errors pass through. An encoding error is replaced.
    """
    try:
        return function(phrase, *args)
    except UnicodeError:
        pass
    raise ValueError(INVALID_PHRASE_MESSAGE) from None
