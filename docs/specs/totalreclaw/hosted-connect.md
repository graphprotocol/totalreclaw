# The connect page of the hosted version

`/connect` in the web app (`app/`) connects an assistant to a vault through our
server, and Settings disconnects it. **Both are in staging builds only.** A production build does not contain them
(`app/src/connectBuild.test.ts` reads the built files).

The hosted version is not end-to-end encrypted like the other TotalReclaw
clients: the server holds the vault's keys and reads the memories to answer the
assistant.

Code: `app/src/pages/ConnectPage.tsx` and `app/src/lib/connect/`.

## The link

The server sends the browser to

    https://<app>/connect#cs=<session id>&host=<server host>

- `cs`: 22 to 64 characters of base64url.
- `host`: must be on the list in `app/src/lib/connect/config.ts`.

The page reads the fragment once and removes it from the address bar.

## 1. The proof

`GET https://<host>/connect/<cs>/attestation`

| Field | Value |
|---|---|
| `quote` | TDX quote, hex |
| `event_log` | JSON string, dstack GetQuote `event_log` |
| `compose_hash` | 32 bytes, hex |
| `os_image_hash` | 32 bytes, hex |
| `eph_pub` | one-time X25519 public key, base64url, 32 bytes |
| `nonce` | base64url, 32 bytes |
| `assistant` | which assistant connects: `grok` or `muse` |

The page shows names from its own list only, and refuses an id that is not on it.

404 or 410: there is no such session.

The quote's 64-byte `report_data` is
`SHA-256("tr-connect-v2" ‖ cs ‖ eph_pub ‖ assistant) ‖ nonce`, where `cs`
and `assistant` are their ASCII bytes. The server takes the assistant from the
session, never from the request.

The page sends nothing unless all of this holds:

1. Intel's signature on the quote verifies, the TCB status is `UpToDate` or
   `SWHardeningNeeded`, the TCB info and QE identity are recent, and the TD is
   not debuggable, migratable or performance-monitored.
2. `report_data` is the value above.
3. The event log replays to RTMR3; every RTMR3 event is a dstack runtime
   event and `system-ready` is among them; `compose_hash` is the measured one.
4. The measured `storage-encrypted` event is `1`.
5. MRTD, RTMR0 to 2, compose hash, OS image hash, app id and the key
   provider's name and id equal one
   entry of the approved list in the app. **The list is empty until a staging
   server exists**, so today the page refuses every server.

Collateral comes from `https://pccs.phala.network`, else from
`GET https://<host>/connect/<cs>/collateral` (the nine dcap-qvl fields as
strings, binary ones hex). Intel's signatures are checked either way.

## The invitation code

A new vault needs a single-use code where the server asks for one (staging and
production, unless the server says otherwise). The code admits one account. The
server then knows the account as invited: it may connect again without a code
(closed browser, Disconnect, after 90 days) until the operator takes that back.
**What stays:** a keyed hash of the account, also after Disconnect and after its
keys are deleted, until the operator removes it. A privacy text for users must say
this.

Before anything else the page tells the server which account comes, signed with
its owner key, so that a person who may not come is refused before anything is
done for them. The keys come last.

`POST https://<host>/connect/<cs>/invitation`

    {"v":1,"owner":"0x…","signature":"0x…","invitation":"ABCD-EFGH-JKMN-PQRS"}

The signature (EIP-191, hex, 65 bytes, the owner's key) is over these lines,
joined by a newline, with the host as in the link and the owner in lower case:

    totalreclaw-invitation-v1
    server: <host>
    session: <cs>
    owner: <owner>

Send it without `invitation` first; ask for a code on `invitation_needed`. Case,
spaces and hyphens in a code do not matter; at most 64 characters.

| Answer | Meaning |
|---|---|
| 204 | go on: connected or invited already, or the code is now held for this sign-in (also where the server asks for no codes) |
| 403 `{"error":"not_signed_by_the_owner"}` | says nothing about the account |
| 403 `{"error":"vault_stopped"}` | the operator stopped this vault; send nothing more |
| 403 `{"error":"invitation_needed"}` | this account needs a code |
| 403 `{"error":"invitation_not_valid"}` | the code is wrong, used, run out or held by another sign-in |
| 429 `{"error":"too_many_tries"}` | 5 wrong codes in this session: start again in the assistant |
| 503 `{"error":"full"}` | the server takes no more vaults now |
| 503 `{"error":"busy"}` | try again in a moment |
| 404, 409 | as for `/complete` |

A sign-in holds one code; a second valid one replaces it. A code is used up when
the keys of its account arrive at `/complete`, and is free again if the sign-in
ends without that. It runs out after 14 days. An account that the server has or
has admitted uses none up.

## 2. The keys

`POST https://<host>/connect/<cs>/complete`

    {"v":2,"client_pubkey":"…","nonce":"…","ciphertext":"…","payload_type":"derived-bundle-v1"}


Encryption is `totalreclaw-pair-v2`: X25519, HKDF-SHA256 with salt `cs` and info
`totalreclaw-pair-v2`, AES-256-GCM with `cs` as associated data. Vector:
`tests/parity/fixtures/pair-v2-seal-v1.json`.

The plaintext is a `derived-bundle-v1` (see `client-consistency.md`): the four vault
keys, the account and, on staging with test vaults only, the owner key
(`signing.kind = "owner-eoa"`). Never the phrase or its seed.

The owner key goes out only for an account on the list in the staging build
(`ownerKeyAccounts` in `config.ts`, empty today). The page computes the account
from the key. For any other account it says it is a test page and sends
nothing. While a list is in force the page offers no new vault, because a new
account is never on it.

| Answer | Meaning |
|---|---|
| 200 `{"v":1,"continue_token":"<base64url, 32 bytes>"}` | taken |
| 403 `{"error":"invitation_needed"}` | a new vault of an account that is not invited, and no code is held |
| 409 | this session is already connected |
| 404, 410 | no such session |
| 503 `{"error":"full"}` | the server takes no more vaults now |
| other | refused |

The page registers the account with the relay (`POST /v1/register`, best effort)
before it sends the keys.

## A key per sign-in (`ENCLAVE_SESSION_KEYS`)

Off by default. With it on, the page never sends a key that can spend or sign
for the account. Sections 1 and 2 change as follows.

- The server makes a key for each sign-in and keeps it sealed. The attestation
  also has `session_key`, its address. The proof is
  `SHA-256("tr-connect-v3" || cs || eph_pub || address (20 bytes) || assistant) || nonce`.
- Before it sends anything secret, the page has the owner add that address to the
  account on the chain.
- `/connect/{cs}/complete` takes the same envelope with
  `"payload_type": "vault-keys-v1"`. The sealed text is
  `{"v":1,"vault_keys":"<the vault-keys-v1 JSON>","owner_signature":"0x…"}`.
- The last step is signed by the owner (EIP-191), over these lines, with no
  newline at the end (`tests/parity/fixtures/connect-keys-signature-v1.json`):

  ```
  totalreclaw-connect-keys-v1
  server: <host>
  session: <cs>
  key: <session_key, lowercase>
  account: <smart account, lowercase>
  chain: <chain id>
  vault-keys-sha256: <hex SHA-256 of the vault_keys string>
  ```
- The server checks that the signer's account is the named one, then asks the
  chain whether the account takes its key now. A refusal writes nothing.
  `403 {"error":"not_signed_by_the_owner"}` is final. On
  `409 key_not_on_chain`, `503 chain_unreachable` and `503 busy` send again
  while the sign-in lasts.

Each connection has its own key. It is kept only with that connection and is
deleted with it; the keys of the vault, which reading needs, are kept with the
vault, without any key that an account knows. The list of connections gives each such
entry `"key": "0x…"`, the address that the owner removes on the chain.

**A key that the chain does not take ends its connection.** At the first call of a
connection after 5 minutes the server asks the chain whether its key is valid. If
the key is turned off, ended by its date or not listed, the connection ends as by
`end` in Settings: its tokens stop, its key is deleted, and with the last
connection the keys of the vault. So turning a key off on the chain stops that
assistant, for reading too, within 5 minutes, also when this server was not told.
Without a usable answer of the chain a connection goes on for at most 1 hour after
the last good one; then its calls get "try again later" and nothing is deleted.
After a restart the 1 hour counts from the sign-in.
A node whose newest block is more than 90 seconds older or newer than the
server's clock gives no usable answer. After
the node fails so, the server asks for no connection for 60 seconds; an error in
the read of one account counts only for that connection, for 60 seconds. While a
sign-in of the vault is under way, the end of its last connection keeps the keys
of the vault.

With a key per connection, what was stored with the owner's key counts as
unknown: nothing reads or writes with it.

A write uses the newest key of a live connection that passed this check. A write
that finds its key refused adds `notice` to the tool answer: make the call again,
or connect again. An open write of a key that ended can no longer land once the
key's own nonce counter was read as not moved; it is then forgotten as sent, so
that saving the memory again stores it. A search never waits for an open write.

An account holds at most 8 keys, and this server takes 20 connections per vault:
the page has to tell the owner to remove an old key when the account is full.

## 3. The way back

The browser goes to
`https://<host>/oauth/authorize/continue?cs=<cs>&ct=<continue_token>`.

## What the server needs

- CORS for the app's origin on the `/connect/` routes.
- The `report_data` value above in each session's quote.
- A compose file with a `key_provider_id`, and no setting from outside the
  compose file that decides where memories go.
- The bundle is checked with core (`parse_bundle_v1`): `signing.address` is not
  trusted as sent.
- The last step (`/oauth/authorize/continue`) works only in the browser that
  started the sign-in.
- A session that never reaches the last step has its keys deleted.

## Where the keys come from

- A vault saved on this device: one passkey step.
- A typed recovery phrase. It is not saved. If its vault has no memories, or is
  not the vault saved on this device, the page asks before it goes on.
- A new one, without a saved vault and only when no list of accounts is in
  force: the page shows a new recovery phrase, asks for some of its words back,
  saves the vault with a passkey where the browser can, and connects.

## Connected assistants

Settings lists the connections of a vault and ends them. The server knows a
vault by its account and computes the account from `owner`, so this does not
depend on which key the bundle carries.

**Settings checks the server first, as the connect page does.** It asks for a
proof over a nonce of its own and applies the five checks of "The proof", with
the same list of approved versions. Until they pass, it signs nothing for the
server and sends nothing more. The signature and the token then go only sealed to
the key of that proof, and only a sealed reply says that something happened. If
the proof fails, Settings says that the server could not be checked; with server
keys it still lists the keys of the chain and turns one off, which needs no server.

With server keys, every failure of the server's part leaves that list: no answer,
a refused or unsealed reply, and a passkey step that did not happen. A token of 5
minutes or more that the server refuses is got again with the button, and the
keys are listed meanwhile; a younger one that it refuses counts as a failure.

**A refused passkey question** (both pages). A browser can refuse one that comes
some seconds after the press that led to it. The page then shows "Continue with
passkey", which asks in that press; what ran before stands: the checked proof,
and on Settings the change that waits for its signature. The browser says the
same for a question the user closed, so "Cancel" is there too.

All routes are under `https://<host>`, with CORS for the app's origin.

| Request | Answer |
|---|---|
| `GET /connections/proof?nonce=<base64url, 32 bytes>` | 200 `{"quote","event_log","compose_hash","os_image_hash","eph_pub","nonce"}`, as for a connect session. The quote's `report_data` is `SHA-256("tr-settings-v1" ‖ eph_pub) ‖ nonce`. 503: try again |
| `GET /connections/collateral` | as `GET /connect/<cs>/collateral` |
| `POST /connections/challenge` `{}` | 200 `{"v":1,"nonce":"<base64url, 22 to 64 characters, one use, 5 minutes>"}` |
| `POST /connections/sealed` `{"client_pubkey","nonce","ciphertext"}` | 200 `{"nonce","ciphertext"}`, the sealed reply; 409 `{"error":"proof_again"}` if the message cannot be opened: check the server again |

`eph_pub` is a key that the server makes when it starts and never stores. The
sealing is that of "The way back" (`totalreclaw-pair-v2`) with
`totalreclaw-settings-request-v1` as `sid`; the reply uses the same shared secret
with `totalreclaw-settings-reply-v1` as `sid` and a new nonce. Inside:

| Message | Reply |
|---|---|
| `{"v":1,"action":"session","owner":"0x…","nonce":"…","signature":"0x…"}` | `{"status":200,"token":"<base64url>","expires_in":300}`, else 401; 503 `busy`: try again in a moment |
| `{"v":1,"action":"list","token":"…"}` | `{"status":200,"connections":[{"id":"…","assistant":"grok","connected_at":<unix seconds>,"last_used_at":<unix seconds>}]}`, newest first, else 401. `last_used_at` is the last refresh of its token, up to an hour old |
| `{"v":1,"action":"end","token":"…","id":"…"}` | `{"status":204}`; 404 if it is gone; else 401 |

A reply other than success is `{"status":<code>,"error":"<reason>"}`. When a nonce
was used for a vault, every older one is void for it.

`id` is 1 to 64 characters of base64url, `token` 22 to 64. Each `id` is listed
once; the times are in seconds. An end that worked replies 204, no other
status. The signature is `0x` + r, s, v of the
EIP-191 `personal_sign` of exactly these four lines, with `owner` in lowercase
and `server` the `host` of the link, with its port if it has one:

    totalreclaw-connections-v1
    server: <host>
    owner: <owner address>
    nonce: <nonce>

Vectors: `tests/parity/fixtures/connections-signature-v1.json` (the signature) and
`settings-proof-v1.json` (the report_data).

The server must:

- check the recovered address against `owner`, and use each nonce once;
- show and end only the connections of that owner, and answer an owner without
  any with an empty list;
- end every token of a connection that is ended, and delete the vault's stored
  keys when its last connection ends, also when that happens by age (90 days at
  most).

## The operator

The operator of the service makes invitation codes and can stop one vault: its connections end, its keys
are deleted and it cannot connect until the stop is lifted. The operator gets no
keys and no memories by it. The app does not use these routes, and no page may
read their answers.

1. `POST /operator/challenge` `{}` answers `{"v":1,"nonce"}`.
2. `POST /operator` with `{"v":1,"action","account","nonce","signature"}`;
   `action` is `stop`, `resume`, `uninvite` or `erase`. The signature (EIP-191, hex, 65 bytes, the
   operator's key) is over these lines, joined by a newline, with the host as in
   the link and the account in lower case:

   ```
   totalreclaw-operator-v1
   server: <host>
   action: <stop, resume, uninvite or erase>
   account: <0x…>
   nonce: <nonce>
   ```

   Answers: `{"stopped":true,"ended":<number>}`, `{"stopped":false}` and
   `{"invited":false}`. `ended` counts the connections that this order ended: a stop
   that is sent again answers 0. `uninvite` means the account needs a new code the next
   time it is new here; it ends no connection.

   `erase` is for a user's request. It takes the account address, not the
   owner's, and answers what it deleted:
   `{"erased":true,"found":{"keys":…,"connections":…,"invited":…,"stopped":…}}`.
   `connections` also counts ended ones that are still stored.
   `"journal_emptied": false` says that the deletion is done, but the database's
   journal could not be cleared yet.
   An account that it does not know is `404 {"error":"unknown_account"}`.
   Connections, keys, open sign-ins, the invited account and a stop are deleted
   (so it also lifts a stop), and the local files at the next clean-up. Nothing
   on the chain is deleted, and the account at the relay (plan, usage) stays.
   The audit log keeps its rows, with a keyed hash of the account, for 180 days.

The operator command writes each stop, resume, erase and uninvite, with the
account address, to a file on the operator's computer before it sends it, and then
looks at `/.well-known/totalreclaw-state.json` (`enclave/README.md`, "An older copy
of the data"). Lines older than 180 days are removed at the next such order, except a stop that nothing has lifted.

A nonce counts once and lasts 5 minutes. 403: `ask_again` (get a new one) or
`not_signed_by_the_operator`. The checks of these orders have their own line, so
the owners' requests never make them wait. 429, 502, 503 and 504 can come from the
proxy in front: ask for a new nonce and try again.

After a stop, and after the last connection ended, a call that runs is cut off, also in
the middle of a change: it gives no answer with memories, and nothing of it is sent any
more. Only a write that is being sent at that moment, or was sent before, can still
land. It is the same when the owner ends the last connection, when the assistant does
(`/oauth/revoke`), and when a token is used a second time. While the user is signing in
again, the keys stay for that sign-in.

An invitation code is ordered with a nonce from the same challenge:
`POST /operator/invitation` with `{"v":1,"nonce","signature"}` answers
`{"code":"ABCD-EFGH-JKMN-PQRS","expires_at":<unix seconds>}`. The signed lines are:

   ```
   totalreclaw-operator-v1
   server: <host>
   action: invite
   nonce: <nonce>
   ```

The server stores only a hash of the code.
