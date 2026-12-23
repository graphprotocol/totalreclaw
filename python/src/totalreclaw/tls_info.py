"""Can this interpreter's TLS library do post-quantum key exchange? (#925)

Python uses the OpenSSL it was linked to. From 3.5 on, OpenSSL offers the
hybrid group ``X25519MLKEM768`` by default. This is a version check only:
Python 3.12 and 3.13 cannot read the negotiated group, and a system crypto
policy can remove the group.
"""
from __future__ import annotations

import logging
import os
import ssl
from dataclasses import dataclass

logger = logging.getLogger(__name__)

_notice_logged = False


@dataclass(frozen=True)
class TlsPqStatus:
    openssl_version: str  # ssl.OPENSSL_VERSION
    library: str  # "OpenSSL" | "LibreSSL" | "other"
    version_tuple: tuple[int, int, int]
    hybrid_capable: bool  # the library can offer X25519MLKEM768

    @property
    def short_version(self) -> str:
        """``OpenSSL 3.0.13``: the name and number, without the date."""
        return " ".join(self.openssl_version.split()[:2])


def tls_pq_status() -> TlsPqStatus:
    version = ssl.OPENSSL_VERSION
    library = next(
        (n for n in ("OpenSSL", "LibreSSL") if version.startswith(n)), "other"
    )
    number = tuple(ssl.OPENSSL_VERSION_INFO[:3])
    return TlsPqStatus(
        openssl_version=version,
        library=library,
        version_tuple=number,
        hybrid_capable=library == "OpenSSL" and number >= (3, 5, 0),
    )


def classical_tls_message(status: TlsPqStatus) -> str:
    if status.library != "OpenSSL":
        return (
            f"TLS: {status.short_version}: whether it offers post-quantum key "
            "exchange is unknown."
        )
    return (
        f"TLS: {status.short_version} is older than 3.5, so it is assumed not to "
        "offer X25519MLKEM768. Connections to the relay then use classical TLS."
    )


def log_tls_notice_once() -> None:
    """One INFO line per process on a classical-only host.
    ``TOTALRECLAW_TLS_NOTICE=0`` silences it."""
    global _notice_logged
    if _notice_logged or os.environ.get("TOTALRECLAW_TLS_NOTICE", "").strip() == "0":
        return
    status = tls_pq_status()
    if not status.hybrid_capable:
        _notice_logged = True
        logger.info("%s", classical_tls_message(status))
