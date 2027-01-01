"""The enclave's MCP endpoint: stateless, dual-era ``POST /mcp`` (spec §4.1, §4.2).

Modules (import them directly; this package imports nothing eagerly, so
``deps`` can name ``auth.TokenResolver`` without an import cycle):

* ``endpoint``    — ``mcp_subsystem()``: the ``/mcp`` route and its lifespan.
* ``auth``        — bearer-token → vault hook (``TokenResolver``, ``VaultGrant``)
  and the ``401`` challenge. ENC-5 implements the resolver.
* ``era``         — the thin ASGI guard for the one 2026-07-28 rule mcp 2.2
  does not enforce (a modern request without ``MCP-Protocol-Version``).
* ``server``      — the SDK ``Server``: identity, instructions, fixed
  capabilities, the empty ``subscriptions/listen`` acknowledgement.
* ``registry``    — the deterministic tool registry ENC-7 fills.
* ``instructions`` — the text every host gets for its model.
"""
