# Deployment Runbook (canonical)

**This is the version-controlled source of truth for deploying TotalReclaw.** The
machine-local `deploy-totalreclaw` skill is a convenience wrapper that should
mirror this file — if they ever disagree, **this file wins** (it's the one that
travels with the repo + gets PR-reviewed).

> Why this exists: the deploy procedure used to live only in gitignored,
> machine-local skill files. It drifted (a dangerous staging↔production service
> mapping error sat there uncaught) and couldn't be PR-reviewed. Keeping the
> runbook here fixes that.

---

## 1. Service ↔ environment ↔ domain map

**Verified 2026-05-31 via `railway domain -s <service>`.** Re-verify if anything
feels off — trust the `api-staging.` / `api.` custom domains, NOT the
`.up.railway.app` names.

| Railway service | Environment | Custom domain | relay `TOTALRECLAW_ENV` |
|---|---|---|---|
| `totalreclaw` | **STAGING** | `api-staging.totalreclaw.xyz` | `staging` |
| `totalreclaw-production` | **PRODUCTION** | `api.totalreclaw.xyz` | `production` |

- `railway up -s totalreclaw` → **STAGING**.
- `railway up -s totalreclaw-production -d` → **PRODUCTION**.

### ⚠️ Naming trap
The **staging** service `totalreclaw` also carries a Railway-internal domain
literally named `totalreclaw-production.up.railway.app`. That subdomain is on the
*staging* service and does NOT make it production. A prior skill version got this
backwards ("`railway up -s totalreclaw` targets PRODUCTION" — **false**). When in
doubt: `railway domain -s totalreclaw` shows `api-staging.` → it's staging.

---

## 2. Chain routing (current — single-chain Gnosis)

Single-chain Gnosis mainnet (chain 100) for both tiers, shipped 2026-06-05
(tracked internally). Verified via `railway variables`:

| Tier | Chain | `/health`-adjacent env |
|---|---|---|
| Free | Gnosis (100) | `PIMLICO_CHAIN_ID=100` |
| Pro | Gnosis (100) | `PRO_PIMLICO_CHAIN_ID=100` |

Both are set on both Railway services (`totalreclaw` staging and
`totalreclaw-production`). Clients read `chain_id` from
`GET /v1/billing/status` (authoritative), not a hardcoded tier→chain map — so
a future chain change needs zero client release.

---

## 3. `/health` contract

The TypeScript relay returns:

```json
{ "status": "ok", "service": "totalreclaw-relay", "version": "<7-char-sha>" }
```

`version` = `process.env.RAILWAY_GIT_COMMIT_SHA.slice(0,7) || "dev"`
(`src/routes/health.ts`). So:
- A **GitHub-integration** deploy stamps the 7-char commit SHA.
- A **local `railway up`** does NOT auto-set the SHA → `version: "dev"` unless you
  inject it (see §5 Step 2).

> This is NOT the old FastAPI shape (`{"status":"healthy","version":"0.3.1","database":"connected"}`).
> The relay is TypeScript; that shape is retired.

**⚠️ A stale/`dev` SHA does NOT prove "not deployed"** (2026-07-02 incident: prod ran
relay-main code while `/health` still reported an old SHA — the deployer had skipped the
Step 2/4 `RAILWAY_GIT_COMMIT_SHA` injection). To verify what code is actually live,
**probe a route that only exists in the new build** (e.g. `POST /v1/billing/topup` →
401 auth-gate = route exists; 404 = old build). Conversely, never claim "deployed" from
the SHA alone after a CLI deploy.

---

## 4. Deploy-SHA sentinel (catch silent skips)

A workflow in the private relay repo (`deploy-sha-sentinel.yml`) runs every 15 min +
on push to main. It asserts:
- staging `/health.version` == `origin/main` short SHA (alerts on `dev` / stale),
- prod `/health.version` is a real SHA, never `dev`.

**Staging GitHub auto-deploy is unreliable — it has silently SKIPPED merges**
(observed 2026-05-31; tracked internally). If the sentinel alerts (or staging shows `dev`/stale),
force a clean deploy per §5 Step 2. Root-cause of the auto-deploy skip lives in
the Railway dashboard GitHub-trigger config (check: "wait for CI" toggle, watch
paths, GitHub app connection).

**A GitHub repo transfer silently disconnects Railway.** GitHub App installations do not
move with a transferred repo. After the relay moved to `graphprotocol` (2026-10-19),
staging stopped auto-deploying for more than three days, until the Railway app was installed on the
org and both services' source was reconnected. Reconnecting also gave production a push
trigger, which had to be deleted. After any transfer or source reconnect, check each
service's deploy triggers: staging has one on `main`, production has none. Incident:
relay `docs/incidents/2026-10-20-staging-deploy-stall.md`.

---

## 5. Procedure

### Step 0 — CI is a hard gate
```bash
cd <totalreclaw-relay checkout>
gh run list --branch main --limit 1 --json conclusion --jq '.[0].conclusion'  # must be "success"
```
**Never deploy on red CI.**

### Step 1 — Staging (normal path = GitHub auto-deploy on merge to relay `main`)
After merge, the sentinel (or a manual check) confirms staging caught up:
```bash
curl -s https://api-staging.totalreclaw.xyz/health | jq -r .version   # want origin/main short SHA
```

### Step 2 — Staging (forced, when auto-deploy skipped or you need it now)
```bash
cd <totalreclaw-relay checkout> && git checkout main && git pull --ff-only
SHA=$(git rev-parse --short HEAD)
railway variables --set "RAILWAY_GIT_COMMIT_SHA=$SHA" -s totalreclaw --skip-deploys
railway up -s totalreclaw --detach
# verify
[ "$(curl -s https://api-staging.totalreclaw.xyz/health | jq -r .version)" = "$SHA" ] \
  && echo "staging OK on $SHA" || echo "FAIL: staging not on $SHA"
```

### Step 3 — E2E against staging (gate before prod)
```bash
cd tests/e2e-batch
RELAY_URL=https://api-staging.totalreclaw.xyz npx tsx batch-e2e.ts --test A --test C --test E
# plus the relay smoke test:
RELAY_URL=https://api-staging.totalreclaw.xyz npx tsx ../e2e-relay/smoke-test.ts
```
Groups A, C and E never write. If the change touches the write path (bundler proxy, write
quota or metering, UserOp handling), also run `--test B`: a 3-fact `executeBatch` on the
staging DataEdge, checked through the subgraph.

Staging provisions every `X-TotalReclaw-Test: true` registration as **Pro** on its first
billing call (`source='staging_test_fixture'`), so these suites only see Pro behaviour.
Seeing Free behaviour on staging needs a registration without that header, which shows in
Telegram without the `[TEST]` prefix.

### Step 4 — Promote to production (manual; never auto)
```bash
cd <totalreclaw-relay checkout> && git checkout main && git pull --ff-only
SHA=$(git rev-parse --short HEAD)
railway variables --set "RAILWAY_GIT_COMMIT_SHA=$SHA" -s totalreclaw-production --skip-deploys
railway up -s totalreclaw-production -d
# HARD GATE — prod must report the SHA we shipped, never "dev":
PROD_VER=$(curl -s https://api.totalreclaw.xyz/health | jq -r .version)
[ "$PROD_VER" = "$SHA" ] || { echo "FAIL: prod version=$PROD_VER expected=$SHA"; exit 1; }
```

---

## 6. Subgraph (single-chain Gnosis, isolated staging)

Two deployments, two manifests. Always deploy through the two scripts below, never from the
default `subgraph.yaml`.

**Both manifests now index DataEdge V2 only.** Deploying one does not move the relay. For the
V1 to V2 switch, follow §6.1.

```bash
cd subgraph
# STAGING (DataEdge V2 0xd3Dc…):
npm run deploy:staging -- --version-label v<X.Y.Z>   # = graph deploy --studio total-reclaw-gnosis-staging subgraph-gnosis-staging.yaml
# PRODUCTION (DataEdge V2 0x774D…):
npm run deploy:prod -- --version-label v<X.Y.Z>      # = graph deploy --studio total-reclaw-gnosis subgraph-gnosis-mainnet.yaml
```
Bump the version label from the currently served version.

**Relays read through The Graph Gateway (since 2026-09-27 staging / 2026-10-01 prod),
with Studio as fallback.** Each relay service has three endpoint vars: `SUBGRAPH_ENDPOINT` and
`PRO_SUBGRAPH_ENDPOINT` (the primary, identical per env since both tiers share one chain), plus
`SUBGRAPH_FALLBACK_ENDPOINT` (Studio, used for one retry only on Gateway upstream errors and
never sent the key). The Gateway key is `GRAPH_API_KEY`: one key per environment, sent only as
an `Authorization: Bearer` header to Gateway hosts. **Never put the key in an endpoint URL;** the
relay refuses key-in-URL endpoints at startup and redacts them in logs.

| Env | Network subgraph ID | Primary (pinned deployment) | Fallback |
|---|---|---|---|
| staging (`totalreclaw`) | `4SPfU4DuuiFG4zsfDuAoRexrxN2XxTuCP5beZSgKFtCU` | `https://gateway.thegraph.com/api/deployments/id/<Qm…>` | `https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis-staging/<v>` |
| production (`totalreclaw-production`) | `AWYQJaB4jUjEm49BPdYbVn7RP8v8usRyqTET2rRHCFTZ` | `https://gateway.thegraph.com/api/deployments/id/<Qm…>` | `https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis/<v>` |

**Studio account.** The subgraphs moved to the team multisig in December 2026. Their Studio URLs
now use user ID `65281`; the old `41768` URLs return `Not found`.

Today (2026-12-02) both `65281` subgraphs serve only the **V2** deployments (§6.1). No V1 Studio
URL works any more. So until the V2 switch, the relays have no working fallback: if the Gateway
fails, the request fails.

**After ANY subgraph deploy:** (1) `graph deploy` to Studio as above; (2) **publish the new
version to the network**. The team multisig owns both network subgraphs, so a publish is a Safe
transaction that needs its signers; (3) wait until the Gateway serves the new deployment ID
at the chain head (`{ _meta { deployment block { number } hasIndexingErrors } }` with the env's
key); (4) repoint all three vars on the matching service in one command (one redeploy).
**Exception: for the V1 to V2 deploy, skip step (4) and follow §6.1**, which also moves
the contract. The block below is for ordinary (non-V2) subgraph deploys only.

```bash
# staging:
railway variables --set "SUBGRAPH_ENDPOINT=https://gateway.thegraph.com/api/deployments/id/<newQm>" \
                  --set "PRO_SUBGRAPH_ENDPOINT=https://gateway.thegraph.com/api/deployments/id/<newQm>" \
                  --set "SUBGRAPH_FALLBACK_ENDPOINT=https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis-staging/<v>" -s totalreclaw
# production (same shape, prod deployment ID + total-reclaw-gnosis/<v>):
railway variables --set "SUBGRAPH_ENDPOINT=https://gateway.thegraph.com/api/deployments/id/<newQm>" \
                  --set "PRO_SUBGRAPH_ENDPOINT=https://gateway.thegraph.com/api/deployments/id/<newQm>" \
                  --set "SUBGRAPH_FALLBACK_ENDPOINT=https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis/<v>" -s totalreclaw-production
```
We pin the **deployment-ID** URL (not `/api/subgraphs/id/…`) so a newly published version can't take
over reads before it's indexed. Verify with `GET /health/deep`: `checks.subgraph.upstream` must
be `gateway` and `status` `ok` (it also flags Gateway lag vs Studio beyond `SUBGRAPH_MAX_LAG_BLOCKS`).
**Rollback:** set `SUBGRAPH_ENDPOINT`/`PRO_SUBGRAPH_ENDPOINT` back to the Studio URL, after you
confirm that the URL answers `_meta` (the Studio user ID changes if the subgraph changes hands,
and the old URL then returns `Not found`). For a V2 switch, use the §6.1 rollback instead. Both
deployments currently have 0 GRT signal and are served by the upgrade indexer only; Studio
fallback covers that indexer going away.

### 6.1 DataEdge V2 switch (one time per environment)

**What V2 is.** `EventfulDataEdgeV2` is the contract that user Smart Accounts write encrypted
memories to. V1 emits `Log(bytes data)` and does not record the caller, so the subgraph trusts the
owner named in the payload. V2 emits `Log(address indexed sender, bytes data)`. The subgraph takes
the owner from `sender`, so one account cannot change another account's facts. Contents stay
encrypted on both versions.

**What changes:**
- Fact IDs in the subgraph become `<sender>:<id>`. Code that looks up a fact by its bare ID finds
  nothing. Clients must handle the new IDs.
- The V2 subgraphs index V2 only. V1 facts are not carried over, and leave recall and export when
  the relay switches. This is intentional (pre-launch test data).
- The relay sends the DataEdge address to clients in `/v1/billing/status`. The contract and the
  subgraph must switch **together**: otherwise new writes land where the relay does not read.
- **Some running clients keep the old DataEdge address.** The Python client (Hermes) resolves it
  on first use and keeps it for the life of the process (its fix ships in 2.7.0, not yet in a
  stable). The OpenClaw plugin 3.4.5 and earlier read it at process start and again whenever
  their 2-hour billing cache expires, so a running plugin recovers within 2 hours without a
  restart. The unreleased plugin 3.5.0 also re-reads it after a rejected write. The MCP server
  (3.8.0 and later) reads the address once at startup. After a `sponsorship_call_not_allowed`
  rejection it reads billing once more, at most once per 60 seconds, and retries the write once
  only if the address changed. It does not re-read when `TOTALRECLAW_DATA_EDGE_ADDRESS` is set,
  and it does not retry when the chain also changed, the address is the same or the re-read
  fails (`mcp/src/subgraph/dataedge-refresh.ts`). MCP 3.7.0 and earlier, the plugin 3.4.5 and
  earlier, and Hermes 2.6.0 do not refresh the address after a write error. The same happens
  after a rollback.
- **A stale client's writes fail; they do not land on the old contract.** The relay paymaster
  rejects them (`sponsorship_call_not_allowed`), and nothing is stored. Restart Hermes or an MCP
  server older than 3.8.0 to fix it at once; the plugin 3.4.5 also recovers when its cache expires. Staging, 2026-12-03: a Hermes gateway that started before the switch failed every
  write until it restarted. On staging, test with a fresh client. Before production, the
  maintainer decides how to handle that window.

| Env | Relay service | V1 DataEdge (retired by the switch) | V2 DataEdge | V2 start block |
|---|---|---|---|---|
| staging | `totalreclaw` | `0xE7a4D2677B686e13775Ba9092631089e35F0BB91` | `0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6` | 49548491 |
| production | `totalreclaw-production` | `0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca` | `0x774D337E68D327545190e0B0f16FE6F495C314fa` | 49564052 |

`contracts/deployed-addresses.json` (`stagingGnosisV2`, `gnosisV2`) is the source for these values.

**V2 subgraph endpoints** (checked 2026-12-02: each deployment's manifest indexes the V2 DataEdge
and start block in the table above):

| Env | V2 deployment ID | Gateway (primary) | Studio (fallback) |
|---|---|---|---|
| staging | `QmUJz18vLWiXvdfUSYVq6bqtTsMF44vNKVeu1rPByJak8n` | `https://gateway.thegraph.com/api/deployments/id/QmUJz18vLWiXvdfUSYVq6bqtTsMF44vNKVeu1rPByJak8n` | `https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis-staging/v0.7.0` |
| production | `QmTJFvsGF2bmdwbgwWv2gFPTL9sn5YyYQKa7hK5FdcCcyC` | not served by the Gateway yet (not published) | `https://api.studio.thegraph.com/query/65281/total-reclaw-gnosis/version/latest` |

**Staging switched on 2026-12-03** to the staging deployment above (Studio `v0.7.0`). The checks in
steps 4 to 6 passed. Step 7's write-authorization check is still open. This staging build predates
the pending mapping fixes; deploy the fixed build to staging when they merge.

Do not switch production to its deployment yet:
- It was built before the pending mapping fixes, so it fails the first check under "Before
  either switch". Deploy the fixed build first, then update this table.
- `version/latest` moves with every Studio deploy. When you switch, use the versioned Studio URL
  (`.../<version label>`) of the deployment the Gateway pins, so primary and fallback serve the
  same deployment.

**Before either switch:**
- The deployed version is built from `main`, after all pending mapping changes and tests merge.
- The V2 version is published, and the Gateway serves its deployment ID at the chain head with
  `hasIndexingErrors: false`.
- `/health/deep` reports the subgraph `ok` before you start.
- The V1 endpoints that you will save for rollback answer `_meta` today. If a fallback URL does
  not, the rollback has no fallback. Keep the V1 version available until the switch is signed off.

**Additionally, before production:** clients that handle the new IDs are released, the staging
checks below pass, and the maintainer approves. Setting a production variable redeploys
**relay `main`**, so compare `/health` `version` with `main` first.

**Staging switch:**

1. Save the current values for rollback. Run this **before** step 3 and one time only. The command
   does not overwrite an existing file, and `jq` keeps the secrets out of it.
   ```bash
   SVC=totalreclaw; F="$HOME/$SVC-v1-vars.json"
   [ -e "$F" ] && echo "STOP: $F exists" || railway variables -s "$SVC" --json | jq '{DATA_EDGE_ADDRESS,
     PRO_DATA_EDGE_ADDRESS, SUBGRAPH_ENDPOINT, PRO_SUBGRAPH_ENDPOINT, SUBGRAPH_FALLBACK_ENDPOINT}' > "$F"
   cat "$F"
   ```
   Both addresses must match the V1 column above. If any value is `null`, stop and ask the
   maintainer. If the file is empty, the read failed: remove that empty file and retry one time.
2. Confirm that the new Gateway endpoint and the new Studio URL both serve the V2 deployment:
   query `{ _meta { deployment block { number } hasIndexingErrors } }` on each. `deployment` must be
   the new `Qm…`. Use a Gateway key of your own, and send it only as an `Authorization: Bearer` header. `/health/deep`
   does not compare deployment IDs, so this is the check that catches a wrong ID.
3. Set all five variables in one command (one redeploy).
   ```bash
   V2=0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6
   GW=https://gateway.thegraph.com/api/deployments/id/<newQm>
   railway variables -s totalreclaw \
     --set "DATA_EDGE_ADDRESS=$V2" --set "PRO_DATA_EDGE_ADDRESS=$V2" \
     --set "SUBGRAPH_ENDPOINT=$GW" --set "PRO_SUBGRAPH_ENDPOINT=$GW" \
     --set "SUBGRAPH_FALLBACK_ENDPOINT=<new staging Studio query URL>"
   ```
   The command can time out and still apply. Before you retry, read the five values again with the
   `railway variables … | jq` part of step 1, **without** the `> "$F"`.
4. Check `https://api-staging.totalreclaw.xyz/health/deep`: `checks.subgraph` is `ok` and
   `upstream` is `gateway`.
5. Check that `/v1/billing/status` returns the V2 `data_edge_address` for a fresh test account.
6. Run the §5 Step 3 E2E suites, including `--test B`. Its `DataEdge:` line must show `0xd3Dc…`,
   without `(default fallback)`. These still pin V1: `enclave/` (`settings.py` `STAGING_DATA_EDGE`, unused until a consumer lands),
   and any host that sets `TOTALRECLAW_DATA_EDGE_ADDRESS` (it overrides billing). The QA export in
   `docs/guides/openclaw-setup.md` already names the V2 address.
   These are V2-ready: `app/e2e/pin-onchain.mjs`, `app/e2e/delete-onchain.mjs`,
   `app/e2e/retype-setscope-onchain.mjs`, `mcp/scripts/e2e-bundle-smoke.cjs`,
   `mcp/scripts/e2e-dual-era-staging.cjs` and `python/tests/test_staging_pin_contract.py`.
   Also run the Python fact-ID E2E:
   `cd python && PYTHONPATH=src:. python tests/e2e/fact_ids_staging_e2e.py`. Its `S0 preflight` line
   must name DataEdge V2, and its `S1` line must show a `<sender>:<payload id>` subgraph ID.
7. Run the write-authorization check: a write from one account that targets another account's fact
   must not change it. There is no script in this repo for the live check. Also confirm that forget
   and pin by ID work from a client with the new IDs, and that an old V1 fact is no longer recalled.

**Production switch:** maintainer only. The same steps with `SVC=totalreclaw-production` in step 1
(a separate file), `-s totalreclaw-production` in step 3, and the production V2 address, deployment
ID, Studio URL and `/health/deep` host. Skip steps 6 and 7: test suites never run against production.
In step 5, use the maintainer's own existing account instead of a test account: the address must be
`0x774D…`. The maintainer then makes one write from that account with a fresh client, and confirms
that it lands on V2 and is recalled. If nobody can do this check, do not switch. For a production
rollback, set `SVC=totalreclaw-production` in the block below.

**Rollback:** restore all five saved values in one command, never only some of them. First read the
file and confirm that both addresses are the V1 address **of the same environment**.
```bash
SVC=totalreclaw; F="$HOME/$SVC-v1-vars.json"; cat "$F"
v() { jq -r --arg k "$1" '.[$k]' "$F"; }
jq -e '(length == 5) and all(.[]; type == "string" and . != "")' "$F" > /dev/null &&
railway variables -s "$SVC" \
  --set "DATA_EDGE_ADDRESS=$(v DATA_EDGE_ADDRESS)" \
  --set "PRO_DATA_EDGE_ADDRESS=$(v PRO_DATA_EDGE_ADDRESS)" \
  --set "SUBGRAPH_ENDPOINT=$(v SUBGRAPH_ENDPOINT)" \
  --set "PRO_SUBGRAPH_ENDPOINT=$(v PRO_SUBGRAPH_ENDPOINT)" \
  --set "SUBGRAPH_FALLBACK_ENDPOINT=$(v SUBGRAPH_FALLBACK_ENDPOINT)"
```
Nothing is set if a value is missing. `railway redeploy` (§7) does **not** restore variables. Facts
written to V2 stay on chain, but are not visible until you switch forward again.

### Dead-shard failure mode (Graph Studio, seen 2026-07-02)
A Studio deployment can die **server-side**: queries return
`Store error: shard not found: shard_bb` — including the `_meta` query itself. Diagnostic
tell: a healthy-but-stalled subgraph still answers `_meta` (with an old block number);
a dead shard **errors outright**. Our staging v0.6.1 first stalled (~June 6) then died
this way while prod ran identical mapping code healthily — it is a Studio infra failure,
NOT a handler bug. **Fix (~10 min): redeploy with a bumped version label + repoint the
env vars above.** All events re-index from chain; nothing is lost. Do not spend time
debugging mappings first.

## 6.5 Stripe env pairing (mode invariant)

A Stripe object (price/product/customer) exists in exactly ONE mode. The pairing
invariant per relay service:

| Service | Key mode | Object IDs must be |
|---|---|---|
| `totalreclaw` (staging) | `sk_test_…` | created in **test mode** |
| `totalreclaw-production` | `rk_live_…` / `sk_live_…` | created in **live mode** |

Copying prod price IDs into staging env vars (or vice versa) yields opaque
`CHECKOUT_FAILED` responses (2026-07-04 incident: `TOTALRECLAW_TOPUP_PRICE_*` on staging
held live-mode IDs → every top-up checkout failed until test-mode twins were created).
When adding any new Stripe-backed feature: create the objects TWICE (test + live) and
set the mode-matching ID in each service.

## 6.6 Write quotas come from the `tiers` table, not env vars

Since relay#80 (2026-11-22), the relay reads the Free and Pro monthly write caps from
`tiers.write_quota`, the same value `GET /v1/tiers` serves. It uses them both to enforce
and to report caps in `/v1/billing/status`. In production that column is synced from the
Stripe product metadata `totalreclaw_write_quota`: at boot, every 6 hours, and through the
admin dashboard's "Sync now".

- `FREE_TIER_WRITES_PER_MONTH` and `PRO_TIER_WRITES_PER_MONTH` are **fallbacks**, used
  only when a `tiers` row is missing. Changing them does not change a cap.
- `PRO_TIER_WRITE_GRACE` (default 1000) is still env-driven.
- Staging tier-sync is a no-op, so staging's `tiers` rows are maintained by hand. Re-sync
  them after any Stripe change to a tier's quota or price. The procedure (guarded SQL via
  `railway run`) is in the internal repo: `docs/specs/ops/shared-database-decision.md`
  §"Running ad-hoc SQL".
- Staging's `FREE_TIER_WRITES_PER_MONTH=50000` has had no effect since relay#80; non-test
  staging Free wallets cap at the `tiers` value (250), like prod.

---

## 7. Rollback
```bash
cd <totalreclaw-relay checkout>
railway deployment list -s totalreclaw-production | head
railway redeploy -s totalreclaw-production    # redeploys current; for an older one, redeploy by id
```
This rolls back code. It does not restore variables. For a DataEdge V2 switch, use the §6.1 rollback.

---

## 8. Package publishing
All publishing goes through GitHub Actions (`gh workflow run ...`). **Never
publish manually.** CI must be green first. Order: Core → MCP → Plugin (npm)
→ Python. Verify each with `npm view` / `pip install --dry-run`. See the
`deploy-totalreclaw` skill for the per-workflow commands.

---

## Key rules
- CI green is a hard gate (staging AND prod).
- `railway up -s totalreclaw` = STAGING; `-s totalreclaw-production` = PRODUCTION. Trust custom domains, not `.up.railway.app` names.
- Production NEVER auto-deploys.
- Always assert `/health.version` == the SHA you shipped. `dev` = SHA not stamped.
- E2E gates prod promotion.
- Ad-hoc SQL against the shared Postgres follows the internal procedure (internal `docs/specs/ops/shared-database-decision.md`): schema-qualified, dry run first, guarded transaction, credential injected by `railway run`, never printed. Never hand-edit production `tiers` (Stripe-synced).
- No `railway` binary? `npx --yes @railway/cli <cmd>` works, run from a directory linked to the TotalReclaw project.
- After a subgraph deploy, publish the new version to the network, then repoint `SUBGRAPH_ENDPOINT` + `PRO_SUBGRAPH_ENDPOINT` (Gateway, pinned deployment ID) and `SUBGRAPH_FALLBACK_ENDPOINT` (Studio) on the matching relay service. For the DataEdge V2 switch, follow §6.1 instead.
