"""Inside the container of the service: what it can reach. Run by image/try.sh."""

from __future__ import annotations

import socket
import ssl

FRONT = "172.31.250.2"


def greeting(address: str, name: str) -> bool:
    """TLS with the real certificate of ``name``, at ``address``."""
    try:
        with socket.create_connection((address, 443), timeout=15) as raw:
            with ssl.create_default_context().wrap_socket(raw, server_hostname=name):
                return True
    except OSError as exc:
        print(f"{address} {name}: {exc!r}")
        return False


for host in ("api-staging.totalreclaw.xyz", "rpc.gnosischain.com"):
    assert socket.gethostbyname(host) == FRONT
    assert greeting(host, host)
assert not greeting(FRONT, "example.com")
assert not greeting(FRONT, "api.totalreclaw.xyz")
assert not greeting("1.1.1.1", "one.one.one.one")
try:
    socket.getaddrinfo("example.com", 443)
except OSError:
    print("ways out: good")
else:
    raise SystemExit("a name outside was resolved")
