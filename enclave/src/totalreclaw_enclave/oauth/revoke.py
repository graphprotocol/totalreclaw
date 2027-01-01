"""``POST /oauth/revoke`` — RFC 7009 token revocation .

Public clients identify with ``client_id`` and send no credentials. The token
type is recognised from its prefix (``token_type_hint`` is accepted and
ignored, RFC 7009 §2.1). A refresh token ends its whole connection; an access
token only itself. The answer is ``200`` with an empty body whether or not
anything was revoked, including for an unknown token or a token of another
client (RFC 7009 §2.2), so the endpoint reveals nothing about tokens.
"""

from __future__ import annotations

import logging

from starlette.requests import Request
from starlette.responses import Response

from totalreclaw_enclave.oauth.http import Endpoint, oauth_error, read_form
from totalreclaw_enclave.oauth.token_endpoint import public_client_violation
from totalreclaw_enclave.oauth.tokens import TokenService

logger = logging.getLogger(__name__)


def revoke_endpoint(tokens: TokenService) -> Endpoint:
    async def revoke(request: Request) -> Response:
        form = await read_form(request)
        if form is None:
            return oauth_error(
                "invalid_request",
                "The body must be application/x-www-form-urlencoded, at most 8 KiB, with no repeated parameter.",
            )
        violation = public_client_violation(request, form)
        if violation is not None:
            return violation
        token, client_id = form.get("token"), form.get("client_id")
        if not token or not client_id:
            return oauth_error("invalid_request", "token and client_id are required.")
        revocation = await tokens.revoke(token=token, client_id=client_id)
        logger.info("oauth.revoke", extra={"outcome": "revoked" if revocation is not None else "no_change"})
        return Response(status_code=200)

    return revoke
