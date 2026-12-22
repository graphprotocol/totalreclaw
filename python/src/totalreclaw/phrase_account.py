"""Keep the recovery phrase out of error messages (#926).

Every call that receives the phrase goes through this module. A library's own
exception can carry its input, so each error raised here has a fixed text and
no other exception attached. It is raised outside the ``except`` block on
purpose: ``from None`` alone leaves the old error in ``__context__``.
"""
from __future__ import annotations

from typing import Any, Callable, Tuple, TypeVar

DERIVATION_PATH = "m/44'/60'/0'/0/0"

INVALID_PHRASE_MESSAGE = (
    "This recovery phrase cannot be read. Check for a wrong word or a wrong "
    "checksum. The words need single spaces between them."
)
GENERATION_FAILED_MESSAGE = "Could not generate a recovery phrase."

_T = TypeVar("_T")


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
    raise ValueError(INVALID_PHRASE_MESSAGE) from None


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
