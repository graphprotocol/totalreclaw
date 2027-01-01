# TotalReclaw Enclave (service)

The enclave is TotalReclaw's attested remote MCP service: a Python 3.12 ASGI app that will run in an Intel TDX confidential VM (dstack), hold paired vaults' keys sealed under a NEAR-derived root, and serve memory tools to hosts that can only be extended through remote MCP. It is a deployed service, not a library: the package carries the `Private :: Do Not Upload` classifier and is never published to PyPI.

Status: in development; not deployed.

> **Threat-model ceiling.** The enclave holds the derived `encryption_key` of every paired vault in RAM and every fact's ciphertext is public on the Gnosis subgraph. A compromise of the enclave discloses the full contents of every paired vault, past and future, and revocation of its session key only stops future writes. This mode is attested custody, not end-to-end encryption; device-side E2EE remains the default tier.

## Dev quickstart

From the repository root, with Python 3.12:

```bash
python3.12 -m venv enclave/.venv
source enclave/.venv/bin/activate
pip install --upgrade pip
pip install -e ./python            # in-repo TotalReclaw client (pulls totalreclaw-core from PyPI)
pip install -e "./enclave[dev]"

cd enclave
ENCLAVE_ENV=dev python -m totalreclaw_enclave
```

If `python3.12 -m venv` fails because `ensurepip` is missing, create the venv with `python3.12 -m venv --without-pip enclave/.venv && curl -sS https://bootstrap.pypa.io/get-pip.py | enclave/.venv/bin/python` and continue from `source enclave/.venv/bin/activate`.

In another shell:

```bash
curl -s http://127.0.0.1:8080/healthz
curl -s http://127.0.0.1:8080/.well-known/totalreclaw-enclave.json
```

`ENCLAVE_ENV=dev` uses a local SQLite file at `.enclave-dev/enclave.sqlite3` (git-ignored), placeholder measurements and no NEAR network access. To test against an unreleased `totalreclaw-core`, build its wheel from `rust/totalreclaw-core` with `maturin build --release --features python-extension --out dist -i python3.12` and `pip install --force-reinstall rust/totalreclaw-core/dist/totalreclaw_core-*.whl` (this is what CI does).

## Tests and lint

```bash
cd enclave
ruff check src tests
ruff format --check src tests
python -m pytest tests/ -v
```

Tests always run as `ENCLAVE_ENV=dev`; `tests/conftest.py` clears any `ENCLAVE_*` variable inherited from your shell and forces the client's relay default to staging.

## Configuration

All configuration comes from environment variables, parsed once at boot into a frozen `Settings` (`src/totalreclaw_enclave/settings.py`). Invalid configuration stops the process with exit code 2 and a message that names the variable, never its value.

Outside dev nobody can read the logs on the machine. So a service that cannot start answers `GET /healthz` for 30 seconds with status 503 and one word, then ends and is started again: `settings`, `machine` (it did not say which program it runs), `key service`, `other key` (the stored data was sealed with another key), `storage` or `unknown`. The answer holds nothing else, and every other request gets an empty 503. Error 502 means that the process does not run, or ended before it could say why (for example a wrong bind address).

| Variable | dev | staging / prod |
|---|---|---|
| `ENCLAVE_ENV` | required: `dev` | required: `staging` or `prod` (no default, ever) |
| `ENCLAVE_PUBLIC_URL` | default `http://127.0.0.1:8080` | required; `https://` origin, no path |
| `ENCLAVE_BIND_HOST` / `ENCLAVE_PORT` | default `127.0.0.1` / `8080` | same defaults |
| `ENCLAVE_DB_PATH` | default `.enclave-dev/enclave.sqlite3` | required |
| `ENCLAVE_LOG_LEVEL` | default `INFO` | `DEBUG` refused in prod |
| `ENCLAVE_ALLOW_OWNER_EOA` | `0` or `1` | `1` allowed in staging only; refused in prod and on the production derivation root |
| `ENCLAVE_DERIVATION_ROOT` | optional; must equal `totalreclaw-enclave-v1/dev` | optional; must equal the environment's root |
| `ENCLAVE_RELAY_URL` | optional override: a fake relay on this machine (loopback); any other address is refused | not overridable |
| `ENCLAVE_NEAR_CONTRACT` | must be unset | staging: optional, a `.testnet` account; prod: required, a `.near` account |
| `ENCLAVE_MEASUREMENT_ID` | default `dev` | required |
| `ENCLAVE_COMPOSE_HASH` / `ENCLAVE_OS_IMAGE_HASH` | default 64 zeros | must be unset; the server asks the machine |
| `ENCLAVE_INFERENCE_POLICY_VERSION` | default `dev` | required |
| `ENCLAVE_SPA_ORIGIN` | default `http://127.0.0.1:5173`; loopback only | staging: required, a preview of the vault app; prod: `https://app.totalreclaw.xyz` |
| `ENCLAVE_GRANT_MAX_AGE_DAYS` | default `90`; 1 to 90 | same default |
| `ENCLAVE_MAX_VAULTS` | default `25`; 0 to 1000. A new vault above it is refused | staging: same default; prod: default `0`, no new vault |
| `ENCLAVE_OPERATOR_ADDRESS` | optional: the address whose key can stop a vault and make invitation codes. Unset: nobody can | same |
| `ENCLAVE_REQUIRE_INVITATION` | `0` (default) or `1`: a new vault needs an invitation code | default `1` |
| `ENCLAVE_SESSION_KEYS` | `0` (default) or `1`: a key per sign-in that the owner adds to the account, and no signing key from the page | same default |
| `ENCLAVE_TRANSPARENCY_URL` | default `https://totalreclaw.xyz/enclave` | same default |

Relay and DataEdge are fixed per environment: dev and staging use the staging relay (`https://api-staging.totalreclaw.xyz`) and the staging DataEdge (`0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6`); only prod uses the production ones. The process does not start, and no `Settings` object can be made, with a relay, DataEdge, chain or derivation root of another environment.

The process also refuses to start while any `TOTALRECLAW_*` variable is set. Those settings belong to a personal install of the client; this service passes each setting to the client itself.

## The measured file

`deploy/app_compose.py` makes `app-compose.json`, the file that fixes what runs in the staging machine, and prints
its SHA-256 (the `compose_hash` that the connect page checks). Run it from `enclave/`:

```bash
python -m deploy.app_compose make deploy/staging.example.json app-compose.json
python -m deploy.app_compose check app-compose.json
```

The inputs are the image with its digest, the private network of the machine's gateway, the id of the key service and
the settings above that may differ. Image
registry and host name are only in the inputs. `check` accepts only the exact bytes that `make` makes, so it refuses
a variable from outside, another start script, public logs, another container and an image without a digest.
It does not say that the inputs are ours: compare them too. `deploy/staging.example.json` holds made-up values. The script refuses an operator address whose key is public because our tests use it.

- **Start.** `deploy/init.sh` is part of the file and runs before Docker. It empties Docker's folders at each start, so only what this file names runs. The images are loaded again each time: without the registry the machine does not start.
- **Data.** The database is in `/dstack/persistent/enclave`, outside Docker's folders, on the encrypted disk.
- **Limit.** Nothing proves that the disk is the newest one. See "An older copy of the data".

## An older copy of the data

If an older copy of the disk is put back, what was ended, stopped or erased since then is in it again. The service cannot tell. With `ENCLAVE_SESSION_KEYS` the chain is still asked about each connection's key, and rows written without that setting count as unknown, so switch it on with an empty disk.

It is noticed from outside: `python -m totalreclaw_enclave.watch https://<service>` (0 all well, 2 alarm, 3 could not look; any other end than 0 needs a person; the fifth "could not look" in a row is an alarm). Run it from cron every minute, on **one computer and one memory file** that the operator command uses too: only then does the job learn of an order. What users end themselves can be put back unnoticed until the next look. The service counts up with each audit entry, gives each number a random mark, and shows them at `/.well-known/totalreclaw-state.json`; anybody can read it, so the count is public. The operator command looks after each order too. It finds a mistake, a restore by the hosting company or a plain swap, not a host that answers the watcher from the current machine and others from the copy. That the host cannot answer in the machine's place rests on the CAA record that names our certificate account.

**At an alarm about the number** (not one that says "could not look"): stop the machine. Do not use that disk again. Start with an empty one; everybody connects again (the memories are on the chain). Then give the stops again that the operator's order file lists and no later `resume` or `erase` with `done` lifts (`orders.jsonl`; keep it). Remove `watch.json`, which still holds the old number.

**After "could not look"** (also as an alarm, at the fifth in a row): bring the service or the network back, keep the disk and `watch.json`, and look again.

## The front door

The measured file has a second container, nginx with `deploy/front.conf`. It gets the certificate itself (TLS-ALPN-01),
so TLS ends inside the machine and nobody needs a password of the DNS. It limits connections and requests by the
address that the machine's gateway names, cuts off slow headers, and writes no log of requests. It has no access to the
socket of the machine or to the data.

The service itself has no route and no DNS to the outside. It reaches only the hosts in `WAYS_OUT` (the relay and the
public node of the chain), through this container, which reads the name in the TLS greeting and passes the encrypted
bytes on. A new address that the service needs must be added there, and that changes the measured file.

## The image

`image/build.sh <file>` builds the image of the staging server into a file and prints its digest. Base images, packages,
crates and the embedding model are fixed by hash, and the image starts without a download. The workflow
`enclave-image.yml` builds it on two machines and compares the digests, runs the tests with the packages of the image,
and starts it from the measured file against a fake machine, with a test certificate server and a
stand-in for the gateway (`image/try.sh`, `image/try_front.py`). It uploads nothing by itself.

**Upload.** Only with the repository variable `ENCLAVE_IMAGE` set to a name such as `ghcr.io/graphprotocol/<image>`, and only when somebody runs the workflow by hand on `hosted`. A job of its own, which builds nothing, then uploads the file that both machines built alike, with the commit as its tag (`image/upload.sh`). It compares the digest before and after. `image/try_upload.sh` tries this with a registry on the same computer.
An upload must keep the digest: copy the file as it is (`skopeo copy oci-archive:…`), because `docker push` may pack it again.

To take newer packages, run the command at the top of `image/run.lock` or `image/build.lock`.

## Sealing

- **What is sealed.** Key bundles and conversation buffers are sealed with XChaCha20-Poly1305 (`sealing.py`). Every key comes from one 32-byte root that stays in Rust (`totalreclaw_core.SealingKeyring`).
- **Roots.** `dev` uses a public constant, so anything sealed in `dev` is readable by anyone: use made-up vaults only. `staging` takes a key from the key service of the machine (`DstackRootProvider`), always of the first key epoch. Each version that the owner of the app id approves gets the same root, and the key of the disk. A change of that service's keys does not change the root. The answer comes from the guest agent of the measured OS, which accepts only the key service that the measured file names; we do not check its signature chain again. `prod` does not start until the NEAR root provider is merged.
- **Lifecycle.** `__main__` registers the `sealing` subsystem first. It loads the root before any other subsystem starts, writes an audit row with the root's public 16-hex `root_id`, and wipes the root at shutdown.
- **Place.** Seal every value with `aad=aad_for(table, column, row_key)`, so that it opens only in its own row and column.
- **One root per database.** The first start writes the `root_id` into the database. A start with another root stops.
- **Clear columns.** A column that is not sealed is not protected by the seal next to it. Take the chain and the contract from the settings and the opened bundle, never from such a column.

`SealingKeyring` is newer than the `totalreclaw-core` on PyPI. Build core from `rust/totalreclaw-core`, as CI does.

## Signed rows

Rows of `vaults`, `connect_sessions`, `auth_codes`, `grants`, `tokens`, `invitations` and `invited_accounts` carry `row_mac`, a code over every other column, with a key of the root (`rows.py`). Write these tables through `SignedRows` only. A row with a wrong code is treated as unknown, and noted once in the audit log. The code does not tell a row from an older copy of the same row: whoever can write the file can put one back.

## MCP endpoint

`POST /mcp` speaks MCP over Streamable HTTP, without sessions, in both protocol versions (2025-11-25 and 2026-07-28; `docs/specs/totalreclaw/mcp-dual-era.md` §6).

- Every request needs `Authorization: Bearer <token>`, `initialize` and `server/discover` too. Without a valid token the answer is `401` with the address of the sign-in metadata. When the token cannot be checked now, the answer is `503`.
- A `TokenResolver` (`mcp/auth.py`) turns a token into a `VaultGrant`. `StoreTokenResolver` reads the tokens of the sign-in server.
- Tools are `ToolSpec` values, passed to `mcp_subsystem(tools=...)`. The registry checks the scope and the arguments before a tool runs, and never repeats an argument in an error.
- `GET` and `DELETE` get `405`; a body over 1 MiB gets `413`; another `Host` or `Origin` is refused.
- A body that is not complete after 15 seconds of waiting gets `408`, on every route. More than 8 open requests of one connection, or 128 in total, get `503`. The server itself has no time limit for request headers: the proxy in front of it must have one.

## Memory tools

`memory/` has the ten tools of `/mcp` (`tools.py`, texts in `descriptions.py`). `tests/fixtures/tools-list.golden.json` pins the list; `UPDATE_GOLDEN=1` writes it again.

- **One client per vault** (`sessions.py`). A tool gets the session of the vault that its token names; nothing in the process is "the current account". A session ends after 30 minutes without use, or when the vault has no keys, is stopped or was connected again. Then the client signs out and the client library drops what it holds for the account. That waits while a write is not settled.
- **Local files** of a vault are in `vaults/<vault hash>` beside the database, mode 0700, and are deleted with its keys. A vault without keys does not wait for the outcome of a write, and a lost write of it is not sent again.
- **No yes from a host.** What only the user may decide (sensitive data, a change of a pinned memory, a forgotten fact) is refused, never asked (`refusals.py`). The answer says what the user can do and where. The log gets the numbers by reason.
- **`totalreclaw_remember`** (`remember.py`) makes the checks of the Hermes tool in the same order. `tests/parity/fixtures/remember-cases-v1.json` is run against both.
- **Errors** (`answers.py`) are fixed sentences, never the text of an exception.
- **Tests** use the real client library against `tests/fake_relay.py`: sign-in, plan, bundler, chain and subgraph on this machine. `PYTHONPATH=src:../python/src python -m tests.local_run` starts the service as its own process with the real model: two users connect with an invitation code over the MCP SDK, save, recall and disconnect, and the operator stops one (about 1 minute). `image/try.sh` runs the same against the built image behind its front door. With `--browser` the vault app then connects to the same server in a headless Chromium (`app/e2e/connect-local.mjs`; 1 to 2 minutes in all). It needs `npm ci` in `app/` and `npx playwright install chromium` once, or `CHROMIUM_PATH`.

## Sign-in

`oauth/` is the OAuth 2.1 server for hosts that connect to `/mcp`: authorization code with PKCE (S256), public clients only.

- **Clients.** `POST /oauth/register`, or the known client `grok`. Every callback is on an exact list (`oauth/policy.py`). A `client_id` is looked up as a string; the server fetches nothing.
- **Flow.** `GET /oauth/authorize` opens a session of 30 minutes and sends the browser to the connect page (`ENCLAVE_SPA_ORIGIN`). Code issue needs the cookie of the browser that started and the one-time token of the connect page, both. Every answer to the host names this server (`iss`, RFC 9207).
- **Tokens.** An access token lives 1 hour. A refresh token lives 90 days and is replaced at each use. A host that did not get the answer can repeat a refresh within 60 seconds of the first one, up to 10 times, and gets the same tokens. Any other use of an old refresh token ends the connection.
- **End.** A connection ends at the latest after `ENCLAVE_GRANT_MAX_AGE_DAYS`. `POST /oauth/revoke` with a refresh token ends it at once.
- **Limits.** 30 refreshes per connection and hour (then `429`), 20 connections per vault (then the one unused longest ends).
- **Storage.** Tokens and codes are stored as SHA-256, in signed rows.
- **503.** Without the root or the database, `/mcp` and the sign-in endpoints that need it answer `503`, never `401`.

## Connect page

`connect.py` has the routes that the connect page of the vault app calls. The contract is `docs/specs/totalreclaw/hosted-connect.md`.

- `GET /connect/{cs}/attestation` gives a quote over the one-time key of the session, `POST /connect/{cs}/complete` takes the vault's keys encrypted to that key. Only `ENCLAVE_SPA_ORIGIN` may read the answers.
- The vault is calculated from the signing key. The chain must be the one of the environment. A bundle with the owner key needs `ENCLAVE_ALLOW_OWNER_EOA=1`.
- The keys are stored sealed, and deleted within about 40 minutes when no connection and no open sign-in uses them.
- A new vault is refused with `503` when `ENCLAVE_MAX_VAULTS` vaults have keys here.
- With `ENCLAVE_REQUIRE_INVITATION`, a new vault needs a code, which the page sends before the keys (`/connect/{cs}/invitation`, signed by the owner). The account then stays invited until `operator_cli ... uninvite 0x<account>`. The operator makes one with `python -m totalreclaw_enclave.operator_cli https://<service> invite`. It counts once, for 14 days; only its hash is stored.
- With `ENCLAVE_SESSION_KEYS`, the keys are stored only once the chain says that the account takes the key of this sign-in. Each connection has its own key, kept only with that connection; a write uses the newest one that passed the check, and the list of connections names it (`key`). The chain is asked about a connection's key at most every 5 minutes: a key that ended ends its connection like Disconnect, and without a usable answer the connection goes on for at most 1 hour (`memory/key_checks.py`).
- `attestation.py`: in `dev` the quote is a stand-in, which the real page refuses. Elsewhere it is the quote of the machine.
- `machine.py` is the client of the machine's local socket (dstack 0.6, guest API v0): which compose file and OS image run here, quotes, and the staging root. Without the socket `staging` does not start. `tests/fake_machine.py` stands in for it; no test has run on a real machine yet.

## Connections

`connections.py`, contract in `docs/specs/totalreclaw/hosted-connect.md` ("Connected assistants" and "The operator").

- **The proof** (`connections_page.py`). The vault app first checks a quote over a key that this process made and over a nonce of the app (`/connections/proof`), and sends the signature and the token only sealed to that key (`/connections/sealed`).
- **The owner** signs a nonce of this server with the owner key and gets a token of 5 minutes that lists the connections of that vault and ends them one by one. It opens nothing else. With the last connection the keys, open sign-ins and everything else of the vault are deleted. The keyed hash of an invited account stays until the operator removes it. `operator_cli ... erase 0x<account>` deletes all of it, for a user's request. Audit rows are deleted after 180 days. An open session of the memory tools takes no new call and closes at once, or when its running calls are done.
- **The operator** can stop one vault and lift the stop, with the key of `ENCLAVE_OPERATOR_ADDRESS`: `python -m totalreclaw_enclave.operator_cli https://<service> stop 0x<account>`. A stop ends the connections, deletes the keys and refuses new ones. It gives no access to keys or memories, and each use is in the audit log.
- Nonces and tokens are not stored. A restart voids them.
- `totalreclaw_status` shows when each connection began and was last used. No tool can end one.

## Invariants every change must keep

- **No plaintext in logs.** Log through `logging.getLogger(__name__)` with constant messages and values as arguments or `extra=` fields. The single root handler (`logs.configure_logging`) redacts any argument or field that is not a short slug, drops exception messages (except `SafeMessageError`), and scrubs phrase- and key-shaped text. Ruff's `G` rules reject f-strings, `%`, `+` and `.format` inside logging calls — and module loggers must be named `logger`, because ruff only checks logging calls on loggers it recognises by name.
- **No plaintext in the audit log.** `AuditLogger.record(event, vault_id=..., details=...)` refuses plaintext-shaped fields (`redaction.py` defines the rule) and stores only a 16-hex `vault_hash`, never the vault address.
- **Staging only.** Nothing in dev or staging may talk to the production relay or DataEdge; `load_settings` refuses it.
- **Schema changes are new migrations.** Append `Migration(N + 1, ...)` to `db/migrations.py`; never edit a released one.

## Adding a subsystem

A subsystem is a `Subsystem(name, routes, lifespan=None)` value (`src/totalreclaw_enclave/subsystems.py`). `routes(settings, deps)` returns Starlette `Route`/`Mount` objects; `lifespan(settings, deps)`, if present, returns an async context manager entered at startup in registration order. Register it by appending to `default_subsystems()`. A duplicate name, or a path registered twice with overlapping methods, fails at app construction (GET and POST routes on one path are fine). Dependencies (settings, database, clock, audit logger, and the sealing placeholders) arrive through `Deps` (`src/totalreclaw_enclave/deps.py`).

## Related

- Python client: [`../python/README.md`](../python/README.md)
- Security policy: [`../SECURITY.md`](../SECURITY.md)
