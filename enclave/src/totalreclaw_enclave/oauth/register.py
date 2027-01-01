"""``POST /oauth/register``: RFC 7591 dynamic client registration.

Order of checks: ``Content-Type: application/json``, a 16 KiB body cap, strict
JSON, then ``clients.validate_registration``. Success is ``201`` with the
registered metadata and no client secret. Errors are RFC 7591 §3.2.2 bodies with
constant descriptions. There is no limit per address; the number of stored
clients is capped instead (``clients.py``).
"""

from __future__ import annotations

import logging

from starlette.requests import Request
from starlette.responses import JSONResponse, Response

from totalreclaw_enclave.oauth.clients import ClientRegistry, RegistrationRejected, validate_registration
from totalreclaw_enclave.oauth.http import (
    JSON_MEDIA_TYPE,
    MAX_JSON_BYTES,
    Endpoint,
    loads_json_strict,
    media_type,
    oauth_error,
    read_body,
)

logger = logging.getLogger(__name__)


def register_endpoint(clients: ClientRegistry) -> Endpoint:
    async def register(request: Request) -> Response:
        if media_type(request) != JSON_MEDIA_TYPE:
            return oauth_error(
                "invalid_client_metadata", "The registration request must be application/json."
            )
        raw = await read_body(request, MAX_JSON_BYTES)
        if raw is None:
            return oauth_error(
                "invalid_client_metadata", "The registration request is too large.", status=413
            )
        try:
            body = loads_json_strict(raw)
        except (ValueError, RecursionError):
            return oauth_error("invalid_client_metadata", "The registration request is not valid JSON.")
        try:
            registration = validate_registration(body)
        except RegistrationRejected as exc:
            logger.info("oauth.register.rejected", extra={"error": exc.error})
            return oauth_error(exc.error, exc.description)
        response_body = await clients.register(registration)
        logger.info("oauth.register.ok", extra={"application_type": registration.application_type})
        return JSONResponse(response_body, status_code=201)

    return register
