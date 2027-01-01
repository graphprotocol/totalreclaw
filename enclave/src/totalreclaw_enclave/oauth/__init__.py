"""The enclave's OAuth 2.1 authorization server (spec §4.1; ENC-5).

Public clients only (``token_endpoint_auth_method: none``), PKCE S256 only,
``authorization_code`` + ``refresh_token`` grants only, one protected resource
(``POST /mcp``). Every redirect URI must exact-match the host allowlist in
``policy.py``. Tokens, codes, the browser-binding cookie and the continue token
are stored as SHA-256 hex, never in the clear; the rows that hold them are
signed (``rows.py``). The server makes no outbound call.

Modules: ``policy`` (fixed rules), ``rows`` (signed rows), ``http``
(request/response helpers), ``metadata`` (RFC 9728 / RFC 8414 documents),
``clients`` + ``register`` (client registration), ``sessions``, ``binding`` and
``authorize`` (sign-in), ``tokens``, ``token_endpoint``, ``revoke`` and
``resolver`` (tokens), ``routes`` (the subsystem). No eager imports.
"""
