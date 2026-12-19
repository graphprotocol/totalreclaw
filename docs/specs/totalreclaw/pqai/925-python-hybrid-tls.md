# #925 — Hybrid post-quantum TLS for the Python clients

Issue: [#925](https://github.com/graphprotocol/totalreclaw/issues/925). Status: implementation spec, draft 2026-12-18.
Parent: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md) (P22–P24, T1).

## 1. Goal

Python clients (the `totalreclaw` package, which Hermes runs) should negotiate the hybrid TLS group `X25519MLKEM768` with the relay. Where they cannot, the user should be able to see that and know the fix.

**What classical TLS exposes to a later quantum attacker** (harvest now, decrypt later):
- the `authKey` bearer value. It gives relay access, not decryption. But it is also a way to test a guessed phrase offline (`docs/SECURITY.md`, "Third ceiling"). For a generated 12-word phrase that test is useless. For a made-up phrase it is not, which is one more reason for [#926](926-bip39-checksum.md);
- query trapdoors, which reveal words while search tags are unkeyed;
- ciphertext that is public on chain anyway.

The pairing WebSocket carries a sealed payload, whose own protection is [#922](922-pair-seal-v3.md).

## 2. Non-goals

- No TLS code of our own. No alternative TLS stack. No pyOpenSSL.
- No hard requirement: we do not refuse to run on OpenSSL < 3.5.
- No server-side change. The endpoints already accept the hybrid group (crypto audit 2026-12-15, for `api.totalreclaw.xyz`, `api-staging.totalreclaw.xyz`, `app.totalreclaw.xyz`, `rpc.gnosischain.com`, `api.pimlico.io`, `gateway.thegraph.com`).

## 3. Facts (measured 2026-12-18 on this repository's build host)

Method: `urllib.request.urlopen("https://pq.cloudflareresearch.com/cdn-cgi/trace")` with `ssl.create_default_context()`. The endpoint reports `kex=` for the negotiated group.

| Interpreter | `ssl.OPENSSL_VERSION` | Negotiated |
|---|---|---|
| System Python 3.12.3 (Ubuntu 24.04) | OpenSSL 3.0.13 | `X25519` (classical) |
| uv-managed CPython 3.13.17 (python-build-standalone) | OpenSSL 3.5.9 | `X25519MLKEM768` |
| Node 22.22.0 (for comparison) | OpenSSL 3.5.4 | `X25519MLKEM768` |

- **No code change is needed when the interpreter links OpenSSL ≥ 3.5.** OpenSSL's default group list offers the hybrid group first. Python's `ssl` module does not override it.
- **Python 3.12 and 3.13 have no `SSLContext.set_groups`** (checked: not in `dir(ssl.SSLContext)`). So the client can neither force the group nor read the negotiated group on these versions.
- httpx and websockets both use the stdlib `ssl` module, so the interpreter's OpenSSL decides.
- **Distribution OpenSSL versions** (Debian sources API and Launchpad, 2026-12-18):

| Distribution | OpenSSL |
|---|---|
| Debian 13 trixie | 3.5.9 |
| Ubuntu 26.04 (resolute) | 3.5.5 |
| Ubuntu 25.10 (questing) | 3.5.3 |
| Ubuntu 24.04 (noble) | 3.0.13 |
| Ubuntu 22.04 (jammy) | 3.0.2 |

- **Not verified:** macOS python.org installers, Homebrew Python, Windows installers, conda, and which base image each official `python:*` Docker tag uses today. Check them before naming them in the docs.

## 4. Design

### 4.1 Detection helper

New module `python/src/totalreclaw/tls_info.py`, pure stdlib, no network:

```python
@dataclass(frozen=True)
class TlsPqStatus:
    openssl_version: str          # ssl.OPENSSL_VERSION
    library: str                  # "OpenSSL" | "LibreSSL" | "other"
    version_tuple: tuple[int, int, int]   # from ssl.OPENSSL_VERSION_INFO[:3]
    hybrid_capable: bool          # library == "OpenSSL" and version_tuple >= (3, 5, 0)

def tls_pq_status() -> TlsPqStatus: ...
```

- The check is version-based only: Python cannot read the negotiated group (§3).
- `hybrid_capable` means "the library can offer `X25519MLKEM768`". It does not prove that it does. A system OpenSSL configuration can remove the group, for example a distribution crypto policy. §4.4 covers that.
- This is not core logic. It describes the host's TLS library, which is client-native by definition (CLAUDE.md, "What legitimately stays client-native").

### 4.2 `totalreclaw doctor`

Add one check to `run_doctor` (`python/src/totalreclaw/cli.py:130`) as the **first** check, before "credentials.json exists". `run_doctor` returns `2` early when `credentials.json` is missing (`cli.py:139-161`), and an operator who has not set up yet should still see the TLS status.

- If `hybrid_capable`:
  `✓ TLS: OpenSSL 3.5.9 supports post-quantum key exchange (X25519MLKEM768)`
- Otherwise:
  `! TLS: OpenSSL 3.0.13 has no post-quantum key exchange. Connections to the relay use classical TLS. Fix: run TotalReclaw on Python linked to OpenSSL 3.5 or newer (see docs/guides/hermes-setup.md#post-quantum-tls).`

The second case is an **advisory**: printed with `_warn`, but it does **not** increment `issues`. `run_doctor` has one counter and returns `1` for any issue (`cli.py:414-419`); there is no separate "warnings" exit code. So an outdated OpenSSL never changes the exit code (`0`, `1` or `2` stay as today) and never blocks setup. This matches how doctor already prints non-fatal notes with `_warn` without counting them (for example `cli.py:408`).

### 4.3 Runtime notice

- One shared helper, `tls_info.log_tls_notice_once()`, logs one `INFO` line per process when `hybrid_capable` is false. Use the same text as doctor, without the fix link. A module-level flag makes it once per process.
- Call it from every place that opens a connection to the relay before or without a `RelayClient`:
  - `RelayClient.__init__` (`python/src/totalreclaw/relay.py:672`);
  - `open_remote_pair_session` (`python/src/totalreclaw/pair/remote_client.py`), which opens the pairing WebSocket before any `RelayClient` exists;
  - any other `httpx` client the setup path builds directly (check `client.py` and `userop.py` when implementing, and add the call where a relay connection is opened).
- No user-facing chat notice. This is a host-configuration issue for the operator, not for the end user in a chat.
- Kill switch: `TOTALRECLAW_TLS_NOTICE=0` silences the log line. Doctor still reports.

### 4.4 Optional live probe (doctor only, opt-in)

`totalreclaw doctor --tls-probe` makes one HTTPS request to the configured relay URL, never to a third party. On Python 3.15+, if `SSLSocket` exposes the negotiated group, doctor reports it. Earlier versions print "not observable on this Python version".

Opt-in, because doctor otherwise makes no new network calls. If the Python 3.15 API is not confirmed when this ships, drop this subsection: it is a nice-to-have.

### 4.5 Documentation

New section "Post-quantum TLS" in `docs/guides/hermes-setup.md`, linked from `docs/guides/headless-deployment.md`:

- **What it protects** and why it is not urgent for stored memories (they are symmetric-encrypted on chain).
- **How to check:** `totalreclaw doctor`.
- **How to fix**, in order of preference:
  1. Use an OS that ships OpenSSL ≥ 3.5 (Debian 13, Ubuntu 26.04).
  2. Run Hermes on a uv-managed Python (`uv python install 3.13`), which bundles OpenSSL 3.5.x (measured: 3.5.9).
  3. In containers, use a base image whose OpenSSL is ≥ 3.5. Check with `python -c "import ssl; print(ssl.OPENSSL_VERSION)"`.
- **Never** recommend disabling certificate verification or swapping TLS libraries.

Also update `docs/guides/env-vars-reference.md` (`TOTALRECLAW_TLS_NOTICE`).

### 4.6 Same gap in other clients (record, do not fix here)

- **ZeroClaw** (`rust/totalreclaw-memory`): reqwest 0.12 with `rustls-tls`. Its `Cargo.lock` has rustls 0.23.37 with `ring` 0.17.14 and no `aws-lc-rs`. The `ring` provider has no ML-KEM group, so the connections are classical. This is inferred from the dependency graph and not handshake-tested.
  - Follow-up issue: handshake-test it, then switch to rustls' `aws-lc-rs` provider or enable its post-quantum group if available.
- **MCP and plugin on Node.** Measured on Node 22.22 (OpenSSL 3.5.4): `X25519MLKEM768` by default. `mcp/package.json` allows Node ≥ 20, and older Node lines bundle older OpenSSL.
  - Follow-up: add the same doctor-style line to `totalreclaw_status` diagnostics using `process.versions.openssl`.

## 5. Tests

| Level | What |
|---|---|
| Unit | `tls_pq_status` with `ssl.OPENSSL_VERSION_INFO` / `ssl.OPENSSL_VERSION` monkeypatched: OpenSSL 3.0.13 → false; 3.5.0 → true; 3.6.x → true; LibreSSL 4.x → false. Doctor output for both branches: the TLS line is printed even when `credentials.json` is missing (exit code stays `2`), and an outdated OpenSSL alone gives exit code `0`. `log_tls_notice_once` logs once per process across `RelayClient` and `open_remote_pair_session`. |
| Runtime notice | One log line per process, silenced by `TOTALRECLAW_TLS_NOTICE=0`. |
| CI matrix | The existing Python CI job prints `tls_pq_status()` for each interpreter it uses. Informational, so the build log shows which interpreters are hybrid-capable. |
| Manual E2E (staging) | Run `totalreclaw doctor` and a remember → recall round trip against `api-staging.totalreclaw.xyz` on (a) system Python 3.12 / OpenSSL 3.0 and (b) uv Python 3.13 / OpenSSL 3.5. Both must work. Doctor must report classical for (a) and hybrid-capable for (b). The negotiated group can be confirmed externally with a `pq.cloudflareresearch.com` check from the same interpreter (method in §3). |

## 6. Rollout

- Ships in the next `totalreclaw` (Python) release. No core change. No relay change.
- Kill switch: `TOTALRECLAW_TLS_NOTICE=0` for the log line. Doctor is read-only.

## 7. Feature-matrix rows (CLAUDE.md)

| Feature | OpenClaw Plugin | MCP Server | NanoClaw | Hermes | IronClaw | ZeroClaw | Notes |
|---|---|---|---|---|---|---|---|
| Hybrid post-quantum TLS to the relay (`X25519MLKEM768`) | Yes on Node with OpenSSL ≥ 3.5 | Yes on Node with OpenSSL ≥ 3.5 | Yes (via MCP) | Depends on the host OpenSSL; `totalreclaw doctor` reports it | Yes (via MCP) | No (rustls + `ring`; inferred) | Measured 2026-12-18: Node 22.22 and uv CPython 3.13.17 hybrid; Ubuntu 24.04 system Python classical. |

Known Gaps rows:
- "Python on OpenSSL < 3.5 uses classical TLS" (LOW; documented; doctor warns).
- "ZeroClaw TLS is classical" (LOW).

## 8. Open questions for the maintainer

1. Is a doctor warning plus docs enough, or should the Hermes setup guide steer users to a uv-managed Python by default?
2. Should the opt-in live probe (§4.4) ship at all?
