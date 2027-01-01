"""Process entry point: ``python -m totalreclaw_enclave`` / ``totalreclaw-enclave``."""

from __future__ import annotations

import sys

import uvicorn

from totalreclaw_enclave.deps import build_deps
from totalreclaw_enclave.logs import configure_logging
from totalreclaw_enclave.sealing import EnclaveSealer, RootProviderError, root_provider_for, sealing_subsystem
from totalreclaw_enclave.settings import SettingsError, load_settings
from totalreclaw_enclave.subsystems import default_subsystems
from totalreclaw_enclave.web import create_app


def main() -> int:
    try:
        settings = load_settings()
        root_provider = root_provider_for(settings)
    except (SettingsError, RootProviderError) as exc:
        # Before logging is configured; the message never contains a value.
        print(f"totalreclaw-enclave: configuration error: {exc}", file=sys.stderr)
        return 2
    configure_logging(settings.log_level)
    # The sealer fetches the root in its subsystem's lifespan, registered first
    # so every later lifespan finds it loaded; the audit hash is keyed from it.
    sealer = EnclaveSealer(root_provider)
    deps = build_deps(settings, root_provider=root_provider, sealer=sealer, vault_hasher=sealer.vault_hash)
    app = create_app(settings, deps, subsystems=(sealing_subsystem(sealer), *default_subsystems()))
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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
