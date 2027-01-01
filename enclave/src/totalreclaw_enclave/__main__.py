"""Process entry point: ``python -m totalreclaw_enclave`` / ``totalreclaw-enclave``."""

from __future__ import annotations

import os
import re
import sys

import uvicorn

from totalreclaw_enclave.attestation import AttestorError, attestor_for
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.machine import MachineError, with_identity
from totalreclaw_enclave.sealing import RootProviderError, root_provider_for
from totalreclaw_enclave.service import service_app
from totalreclaw_enclave.settings import SettingsError, load_settings
from totalreclaw_enclave.start_failure import Word, say_why


def _say(word: Word) -> None:
    """Only on the machine, where nobody can read the logs."""
    if os.environ.get("ENCLAVE_ENV", "").strip() not in ("staging", "prod"):
        return
    # Not from the settings: they can be what is wrong.
    port = os.environ.get("ENCLAVE_PORT", "").strip()
    usable = re.fullmatch(r"[0-9]{1,5}", port) and 1 <= int(port) <= 65535
    say_why(
        word, os.environ.get("ENCLAVE_BIND_HOST", "").strip() or "127.0.0.1", int(port) if usable else 8080
    )


def main() -> int:
    # onnxruntime reports its use to Microsoft unless this is set before it is loaded.
    os.environ["ORT_DISABLE_TELEMETRY"] = "1"
    try:
        settings = load_settings(with_identity(os.environ))
        root_provider = root_provider_for(settings)
        attestor = attestor_for(settings)
    except (SettingsError, MachineError, RootProviderError, AttestorError) as exc:
        # Before logging is configured; the message never contains a value.
        print(f"totalreclaw-enclave: configuration error: {exc}", file=sys.stderr)
        _say(Word.MACHINE if isinstance(exc, MachineError) else Word.SETTINGS)
        return 2
    configure_logging(settings.log_level)
    app = service_app(settings, root_provider, attestor)
    try:
        uvicorn.run(
            app,
            host=settings.bind_host,
            port=settings.bind_port,
            log_config=None,  # keep configure_logging's single redacting handler
            access_log=False,  # raw paths carry capability ids; RequestLogMiddleware logs templates
            proxy_headers=False,  # no trusted proxy: TLS terminates in the CVM (ENC-13)
            server_header=False,
            lifespan="on",
        )
    except SystemExit:
        if app.state.start_failure is not None:
            _say(app.state.start_failure)
        raise
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
