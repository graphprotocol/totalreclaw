# The connect page of the hosted version

`/connect` in the web app (`app/`) connects an assistant to a vault through our
server. **It is in staging builds only.** A production build does not contain it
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

404 or 410: there is no such session.

The quote's 64-byte `report_data` is
`SHA-256("tr-connect-v1" ‖ cs ‖ eph_pub) ‖ nonce`.

The page sends nothing unless all of this holds:

1. Intel's signature on the quote verifies, the TCB status is `UpToDate` or
   `SWHardeningNeeded`, the TCB info and QE identity are recent, and the TD is
   not debuggable, migratable or performance-monitored.
2. `report_data` is the value above.
3. The event log replays to RTMR3; every RTMR3 event is a dstack runtime
   event and `system-ready` is among them; `compose_hash` is the measured one.
4. The measured `storage-encrypted` event is `1`.
5. MRTD, RTMR0 to 2, compose hash, OS image hash and key provider equal one
   entry of the approved list in the app. **The list is empty until a staging
   server exists**, so today the page refuses every server.

Collateral comes from `https://pccs.phala.network`, else from
`GET https://<host>/connect/<cs>/collateral` (the nine dcap-qvl fields as
strings, binary ones hex). Intel's signatures are checked either way.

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
(`ownerKeyAccounts` in `config.ts`, empty today). For any other account the page
says it is a test page and sends nothing.

| Answer | Meaning |
|---|---|
| 200 `{"v":1,"continue_token":"<base64url, 32 bytes>"}` | taken |
| 409 | this session is already connected |
| 404, 410 | no such session |
| other | refused |

The page registers the account with the relay (`POST /v1/register`, best effort)
before it sends the keys.

## 3. The way back

The browser goes to
`https://<host>/oauth/authorize/continue?cs=<cs>&ct=<continue_token>`.

## What the server needs

- CORS for the app's origin on the three `/connect/` routes.
- The `report_data` value above in each session's quote.
- The last step (`/oauth/authorize/continue`) works only in the browser that
  started the sign-in.
- A session that never reaches the last step has its keys deleted.

## Where the keys come from

- A vault saved on this device: one passkey step.
- A typed recovery phrase. It is not saved. If its vault has no memories, or is
  not the vault saved on this device, the page asks before it goes on.

Not built yet: creating a vault on this page, and disconnecting.
