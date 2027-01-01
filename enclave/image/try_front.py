"""Use the front door as its clients do, and as somebody who wants to block it.

python image/try_front.py <port of the front container> <host name> [certificate | word <word>]
"""

from __future__ import annotations

import contextlib
import socket
import ssl
import sys
import time

PORT, HOST = int(sys.argv[1]), sys.argv[2]


def connect(address: str = "192.0.2.1", *, proxy: bool = True) -> socket.socket:
    raw = socket.create_connection(("127.0.0.1", PORT), timeout=20)
    if proxy:
        family = "TCP6" if ":" in address else "TCP4"
        raw.sendall(f"PROXY {family} {address} {address} 1000 443\r\n".encode())
    return raw


def tls(raw: socket.socket, name: str = HOST) -> ssl.SSLSocket:
    context = ssl._create_unverified_context()  # the test certificate server is not in any list
    return context.wrap_socket(raw, server_hostname=name)


def ask(line: str, address: str = "192.0.2.1", headers: str = "", body: bytes = b"") -> tuple[int, str]:
    head = whole_answer(line, address, headers, body).split(b"\r\n\r\n")[0].decode()
    return int(head.split()[1]), head


def whole_answer(line: str, address: str = "192.0.2.1", headers: str = "", body: bytes = b"") -> bytes:
    with tls(connect(address)) as s:
        length = f"Content-Length: {len(body)}\r\n" if body else ""
        s.sendall(
            f"{line} HTTP/1.1\r\nHost: {HOST}\r\nConnection: close\r\n{length}{headers}\r\n".encode() + body
        )
        answer = b""
        with contextlib.suppress(OSError):
            while part := s.recv(65536):
                answer += part
    return answer


def refused(raw: socket.socket, name: str = HOST) -> bool:
    try:
        tls(raw, name).close()
    except OSError:
        return True
    return False


def certificate() -> bytes:
    with tls(connect()) as s:
        return s.getpeercert(binary_form=True) or b""


def wait_for_certificate() -> None:
    for _ in range(90):
        with contextlib.suppress(OSError, IndexError):
            if ask("GET /healthz")[0] == 200:
                return
        time.sleep(1)
    raise SystemExit("no certificate, or no service behind the front door")


def wait_for_word(word: str) -> None:
    """A service that cannot start says why, and nothing more."""
    answer = b""
    for _ in range(60):
        with contextlib.suppress(OSError):
            answer = whole_answer("GET /healthz")
            if answer.startswith(b"HTTP/1.1 503 ") and answer.endswith(f'{{"status":"{word}"}}'.encode()):
                break
        time.sleep(1)
    else:
        raise SystemExit(f"not the word {word}: {answer!r}")
    status, head = ask("POST /mcp")
    assert status == 503 and "content-length: 0" in head.lower(), head


def main() -> None:
    if sys.argv[3:4] == ["word"]:
        wait_for_word(sys.argv[4])
        return
    wait_for_certificate()
    if sys.argv[3:] == ["certificate"]:
        print(ssl.DER_cert_to_PEM_cert(certificate()))
        return
    status, head = ask("GET /healthz")
    assert status == 200 and "strict-transport-security" in head.lower(), head
    status, head = ask("GET /.well-known/acme-account")
    assert status == 200 and "text/plain" in head, head
    assert refused(connect(), "other.example.org"), "another name got an answer"
    assert refused(connect(proxy=False)), "a connection without the gateway's line got an answer"

    # A flood from one address: also with a false header, and the next address is free.
    flood = [ask("GET /connect/x", "192.0.2.2", f"X-Forwarded-For: 192.0.2.{n}\r\n")[0] for n in range(100)]
    assert 429 in flood and flood[0] != 429, flood
    assert ask("GET /connect/x", "192.0.2.3")[0] != 429
    assert 429 in [ask("GET /oauth/authorize", "192.0.2.9")[0] for _ in range(100)]
    assert ask("GET /healthz", "192.0.2.2")[0] == 200
    # One IPv6 user is a whole /64.
    flood = [ask("GET /connect/x", f"2001:db8:1:2::{n:x}")[0] for n in range(100)]
    assert 429 in flood, flood
    assert ask("GET /connect/x", "2001:db8:1:3::1")[0] != 429
    # An assistant has few addresses for all its users.
    assert 429 not in [ask("POST /mcp", "192.0.2.4")[0] for _ in range(100)]

    assert ask("POST /operator", body=b"x" * 17_000)[0] == 413
    assert ask("POST /mcp", body=b"x" * 17_000)[0] != 413

    # Connections that say nothing: one address fills its own places only.
    silent = [connect("192.0.2.5") for _ in range(100)]
    time.sleep(1)
    assert refused(connect("192.0.2.5")), "no limit for the connections of one address"
    assert ask("GET /healthz", "192.0.2.6")[0] == 200
    for one in silent:
        one.close()
    # One customer with many networks, and one that is silent for some seconds.
    for name in ("2001:db8:9:{:x}::1", "198.51.100.{}"):
        many = [connect(name.format(n)) for n in range(1, 201)]
        time.sleep(1)
        assert refused(connect(name.format(250))), "no limit for the connections of one network"
        assert ask("GET /healthz", "192.0.2.6")[0] == 200
        time.sleep(4)
        assert ask("GET /healthz", name.format(250))[0] == 200, "silent connections keep their places"
        for one in many:
            one.close()
    # Our name in the greeting, another one in the request. try.sh looks for the path in the log.
    with tls(connect("192.0.2.8")) as s, contextlib.suppress(OSError):
        s.sendall(b"GET /connect/x?other=1 HTTP/1.1\r\nHost: other.example.org\r\n\r\n")
        assert s.recv(100) == b"", "another name in the request got an answer"

    # A body that comes byte by byte holds its place for some seconds only, and nobody needs a token for it.
    for path, longest in (("/mcp", 12), ("/operator", 28)):
        started = time.monotonic()
        with tls(connect("192.0.2.10")) as slow, contextlib.suppress(OSError):
            slow.sendall(f"POST {path} HTTP/1.1\r\nHost: {HOST}\r\nContent-Length: 1000\r\n".encode())
            slow.sendall(b"Content-Type: application/json\r\n\r\n")
            slow.settimeout(1)
            while time.monotonic() - started < 60:
                slow.sendall(b"x")
                with contextlib.suppress(TimeoutError):
                    if not slow.recv(4096):
                        break
        assert time.monotonic() - started < longest, f"a slow body on {path} was not cut off"

    # A header that never ends.
    started = time.monotonic()
    with tls(connect("192.0.2.7")) as slow, contextlib.suppress(OSError):
        slow.sendall(b"GET /healthz HTTP/1.1\r\n")
        while slow.recv(100):
            pass
    assert 5 < time.monotonic() - started < 15, "a slow header was not cut off"
    print("front door: good")


if __name__ == "__main__":
    main()
