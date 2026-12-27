# Release process

TotalReclaw ships via a **release-candidate (RC) then promote** flow. Every
stable version on npm / PyPI / crates.io was first validated as an RC against
real-user QA on staging.

> **Retired channel — ClawHub (2026-07-30).** The OpenClaw plugin used to ship
> to ClawHub in parallel with npm. A registry-side defect (duplicate `skills`
> rows for one slug make every slug-scoped `.unique()` lookup throw) left
> publishes permanently invisible: `clawhub publish` returns OK with a release
> id, the listing never advances, and `scan` / `delete` / `hide` all fail. Ours
> froze at `3.3.13`; `3.4.0` and `3.4.1` both published into the void. Upstream:
> [openclaw/clawhub#3212](https://github.com/openclaw/clawhub/issues/3212).
> npm is now the only channel for the plugin.

> **Retired workflow — `promote-rc.yml` (2026-08-16, issue #625).** The
> "publish RC, then promote the same artifact to stable" two-step no longer
> exists as a working path. `promote-rc.yml` failed on npm, PyPI, AND
> crates.io the same day it was last used (core 2.6.0 → all three
> registries) — every failure was a gate bug, not a content problem, and the
> gate bugs turned out to be structural (npm Trusted Publisher binds
> `@totalreclaw/core` / `@totalreclaw/mcp-server` to `npm-publish.yml` only,
> exactly like the plugin before it; no publish workflow ever created the RC
> git tag its tag-backfill step depended on; PyPI/crates.io "promote" were
> always no-op placeholders). The file now fails fast with a pointer instead
> of silently misleading. **The single procedure for every package is
> dispatching the relevant `publish-*.yml`: `-f release-type=rc` for an RC,
> then `-f release-type=stable` for the stable** — see "Standard flow"
> below.

This guide is for maintainers. Users install stable artifacts via the
integration-specific setup guides (`openclaw-setup.md`, `hermes-setup.md`,
etc.) and don't need to know about RCs.

## Environment binding rule (HARD INVARIANT)

**RC and stable artifacts both default to PRODUCTION
(`https://api.totalreclaw.xyz`). Staging is opt-in at runtime.**

| `release-type` | Default `TOTALRECLAW_SERVER_URL` | How to reach staging |
|---|---|---|
| `rc` | `https://api.totalreclaw.xyz` | `export TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz` |
| `stable` | `https://api.totalreclaw.xyz` | same env override (maintainers only) |

This is the "F flip" (#198, 2026-05-07; plugin 3.3.12-rc.1, Python client
2.3.12-rc.1). Before it, RC builds defaulted to staging and stable builds got a
publish-time rewrite to production. That stranded anyone who installed an RC
with their memories on a relay that has no SLA and may be wiped between QA
cycles. The rewrite step was removed; the source binds to production for both
release types.

What this means in practice:
- **QA and maintainers must set the staging URL themselves** before any client
  command talks to a relay: `TOTALRECLAW_SERVER_URL=https://api-staging.totalreclaw.xyz`.
  An RC run without it creates accounts and writes on production.
- Production has **billed Stripe tiers, real chain anchoring, real backups**.
  Never point QA runs or throwaway test accounts at it.
- User env (`TOTALRECLAW_SERVER_URL=...`) always wins; only the default is fixed.

**Publish-time guards** (each fails the publish, for both release types, if a
staging URL is bound as a default in the built artifact or the production
default is missing). Every published artifact has one:
- OpenClaw plugin: `skill/scripts/check-url-binding.mjs` (publish step + `prepublishOnly`).
- MCP server: `mcp/scripts/check-url-binding.cjs` (publish step + `prepublishOnly`, added for internal#673).
- Everything else runs `scripts/check-url-binding.cjs` against the unpacked
  artifact (internal#706), one profile per artifact:
  - NanoClaw (`nanoclaw`): the packed npm tarball; both default sites
    (`dist/billing.js`, `mcp/nanoclaw-agent-runner.ts`) must fall back to
    production.
  - Python client (`python-client`): the built wheel; `_HARDCODED_DEFAULT_URL`
    in `relay.py` and `DEFAULT_RELAY_URL` in `pair/remote_client.py` must
    bind production.
  - `totalreclaw-memory` (`memory-crate`): the packaged `.crate`;
    `DEFAULT_RELAY_URL` in `src/backend.rs` must bind production.
  - `@totalreclaw/client` (`client`), `@totalreclaw/core` on npm
    (`core-npm`), the `totalreclaw-core` crate and PyPI sdist
    (`core-crate`) and wheels (`core-wheel`): these bind no relay URL at
    all, so any relay URL fails, production included.

  Every profile also rejects any quoted staging URL in shipped code and the
  staging host inside shipped binaries. Comments, banner copy and the
  staging-detection checks (a host without a scheme) pass. The guard's own
  tests (`scripts/check-url-binding.test.cjs`) run in CI.

## Flow

```
PR merged to main
    │
    ▼
Trigger publish-*.yml with release-type=rc
    │
    ▼
RC artifacts land on public registries (pre-release channel)
    │
    ▼
Auto-QA (Phase 1: manual dispatch / Phase 2: webhook-triggered)
    │
    ├─ NO-GO ─────► Yank RC, fix, publish rc.N+1
    │
    └─ GO
        │
        ▼
Dispatch the SAME publish-*.yml with release-type=stable
    │
    ▼
Stable artifacts land on public registries (latest / default tag)
    │
    ▼
Announce (GitHub release, Telegram, website)
```

### OpenClaw plugin: the embedder bundle

The `publish-plugin` job builds the embedder bundle, writes the hash of its manifest into the package, uploads both files to the GitHub release `v<version>`, and only then runs `npm publish`. The check unpacks the bundle and embeds a few texts with its libraries. The workflow `embedder-bundle.yml` also runs one Linux-built bundle on Linux ARM, macOS and Windows. A dry run does the build (twice, the files must be the same) and the checks and uploads nothing. A stable release is marked latest only after npm has the package. The bundle's packages are locked in `scripts/embedder-bundle/`; change versions there and regenerate the lock file with `npm install --package-lock-only`.

If the job stops after the upload and before npm has the version, run it again. It keeps files that are the same and stops when they differ (another commit). Then, only if `npm view @totalreclaw/totalreclaw@<version>` finds nothing, delete the two `embedder-v1` assets of that release and run the job again. Never delete the assets of a published version: the package takes no other bundle.

## Client tool-shipping checklist (Hermes)

A Hermes agent tool only works when it exists in **four** places. Shipping fewer than
four passes unit tests and still leaves the tool invisible or unroutable in real chat:

1. `python/src/totalreclaw/hermes/schemas.py` — the schema (`NAME = {...}`)
2. `python/src/totalreclaw/hermes/__init__.py` `register()` — the `ctx.register_tool(...)`
   call (**this is what puts it in the model's function list**)
3. `python/src/totalreclaw/hermes/plugin.yaml` `provides_tools` — the manifest
4. `docs/guides/hermes-setup.md` Tools table — routing steering for the agent

This bug class has now shipped **twice**: pin/unpin in 2.3.1 (schemas+manifest, no
register — caught rc6) and `totalreclaw_top_up` in 2.4.5rc10 (schema+handler, in
NEITHER manifest nor register — caught only by the S5 re-QA, internal#412). The
`test_hermes_plugin_manifest_parity.py` shield originally pinned only
manifest↔register, so a tool missing from BOTH slipped through. That gap is now
closed: `TestSchemasRegisterParity` in
`python/tests/test_hermes_plugin_manifest_parity.py` (issue #427) anchors on
`schemas.py` and asserts every `totalreclaw_*` schema dict is EITHER registered by
`register()` (stable or RC path) OR listed in the in-test `DORMANT_SCHEMAS`
allow-list with a per-entry reason — so a schema+handler that is registered nowhere
(the `totalreclaw_top_up` bug class) now fails CI. It also asserts the inverse
(every registered `totalreclaw_*` name traces back to an authored schema). Reviewers
should still eyeball all four places on any tool-adding PR, but a forgotten
registration is now caught automatically.

## Cross-registry version scheme

The RC suffix differs between registries because their pre-release formats
differ. Ship with the table below in front of you.

| Registry   | RC format             | Example            | User install (RC)                                      |
|------------|-----------------------|--------------------|--------------------------------------------------------|
| npm        | `<base>-rc.<N>`       | `2.1.0-rc.1`       | `npm install @totalreclaw/core@rc`                     |
| crates.io  | `<base>-rc.<N>`       | `2.1.0-rc.1`       | `cargo add totalreclaw-core@=2.1.0-rc.1`               |
| PyPI       | `<base>rc<N>` (PEP440)| `2.1.0rc1`         | `pip install totalreclaw==2.1.0rc1`                    |

- **npm** uses a `rc` dist-tag (not `latest`). Users who run
  `npm install @totalreclaw/core` without `@rc` get the current stable.
- **crates.io** has no dist-tag system. Cargo's pre-release semver rule
  means `"2.0"` / `"2.1"` / `"^2"` all refuse pre-release versions
  implicitly; users must explicitly pin `=2.1.0-rc.1`.
- **PyPI** `pip install foo` ignores pre-release resolutions by default; users
  pin with `==2.1.0rc1` or pass `--pre`.

## Standard flow (Wave 1 / Phase 1)

1. **Land the PR, with the version already set.** Merge to `main`. The
   checked-in version in `package.json` / `pyproject.toml` / `Cargo.toml`
   must already be the clean stable string you intend to ship (e.g.
   `2.6.1`), and that version must not be published yet. Bump it in this
   PR, before the first RC, never between the RC and the stable.

   Don't commit an `-rc.N` / `rcN` suffix. In `rc` mode each workflow
   strips an existing RC suffix and appends `-rc.<N>` (npm, crates.io) or
   `rc<N>` (PyPI) inside the run, and never commits it. In `stable` mode it
   publishes the checked-in string unchanged, so a committed suffix would
   ship as the stable (on npm, under the `latest` dist-tag).

2. **Dispatch the relevant publish workflow** via the GitHub Actions UI or
   `gh workflow run`:

   ```bash
   # npm packages (core, client, mcp-server, nanoclaw, plugin, all).
   # "all" leaves out nanoclaw while its hooks write the older search tags.
   gh workflow run npm-publish.yml \
     -f package=all \
     -f release-type=rc \
     -f rc-number=1

   # crates.io (totalreclaw-core, totalreclaw-memory, all).
   # While totalreclaw-memory is parked on core 2.9, "all" publishes core only.
   gh workflow run publish-crates.yml \
     -f crate=all \
     -f release-type=rc \
     -f rc-number=1

   # PyPI — PyO3 core
   gh workflow run publish-pypi.yml \
     -f release-type=rc \
     -f rc-number=1

   # PyPI — Python client
   gh workflow run publish-python-client.yml \
     -f release-type=rc \
     -f rc-number=1

   ```

   Pass the next free `rc-number` (it defaults to `1`). npm and PyPI fail
   the run if that RC version already exists; crates.io treats it as
   already published, so the run goes green and publishes nothing.

3. **Wait for green builds.** The workflows do not touch the stable
   `latest` channel in `rc` mode, so even if a build is flaky, the stable
   surface is untouched.

4. **Run auto-QA** against the published RCs. Use the `qa-totalreclaw`
   skill in `rc-mode`; point it at the RC versions. Reports land in
   `totalreclaw-internal/docs/notes/QA-<integration>-<YYYYMMDD>.md`.

5. **On GO verdict: dispatch the SAME `publish-*.yml` workflow again, with
   `release-type=stable`.** First complete "Before any stable promote"
   (below): tidy the CHANGELOG and write the "What's new" summary. There is no separate "promote" workflow
   (`promote-rc.yml` was retired 2026-08-16, issue #625 — see the note at
   the top of this guide). This is a fresh build of `main` at the
   checked-in version string, not a repack of the RC artifact — true for
   npm, PyPI, AND crates.io alike, since none of the three registries has a
   retag mechanism.

   No version-bump PR comes first: the checked-in version is already the
   stable string (step 1). Because the stable is a fresh build, it is the
   build QA tested only if the package's directory on `main` has no commits
   since the RC was published. Check that; if there are any, publish a new
   RC and QA it instead. Then dispatch:

   ```bash
   # npm (core, client, mcp-server, nanoclaw, plugin, all; "all" leaves out nanoclaw)
   gh workflow run npm-publish.yml \
     -f package=core \
     -f release-type=stable

   # crates.io (totalreclaw-core, totalreclaw-memory, all).
   # While totalreclaw-memory is parked on core 2.9, "all" publishes core only.
   gh workflow run publish-crates.yml \
     -f crate=all \
     -f release-type=stable

   # PyPI — PyO3 core
   gh workflow run publish-pypi.yml \
     -f release-type=stable

   # PyPI — Python client
   gh workflow run publish-python-client.yml \
     -f release-type=stable
   ```

   Dispatching a stable at a version that is already published is **not**
   a harmless no-op everywhere:

   - **npm**: each job's "Guard — refuse to republish an existing version"
     step fails the job (exit 1) before it publishes anything.
   - **PyPI**: `publish-python-client.yml` fails at its same-version guard;
     `publish-pypi.yml` fails at upload, because PyPI refuses a file that
     already exists.
   - **crates.io**: the publish step treats "already uploaded" as success,
     so the run goes green and publishes nothing.

   So after a partial failure, re-dispatch only what did not publish (for
   npm, `-f package=<name>` rather than `all`).

   This has been the OpenClaw plugin's ONLY npm path since 2026-07-13 (npm
   allows exactly one Trusted Publisher per package, and the plugin's is
   `npm-publish.yml`) — the same constraint that, as of 2026-08-16, also
   applies to `@totalreclaw/core` and `@totalreclaw/mcp-server`. It is now
   simply the procedure for every package on every registry, not a
   plugin-specific exception.

6. **Advertise the new stable to the fleet — set `LATEST_STABLE_PYTHON` on BOTH
   relay services.** This is the single env flip that makes the automatic update
   notice fire fleet-wide: the relay serves it in `/v1/billing/status` →
   `features.latest_stable_python`, and every Hermes client compares it against
   its installed `__version__` and nudges the user to say "update TotalReclaw"
   (once per 24h). Set it **only after** the PyPI stable publish above has
   succeeded — advertising a version that isn't installable yet would nudge
   users toward a `pip install` that resolves to an older build. Use the STABLE
   version string (no `rc`), e.g. `2.4.5`:

   ```bash
   # Staging first (verify), then production. Match to the version you just published.
   railway variables --set "LATEST_STABLE_PYTHON=2.4.5" -s totalreclaw
   railway variables --set "LATEST_STABLE_PYTHON=2.4.5" -s totalreclaw-production
   # `railway variables --set` triggers an automatic redeploy; it may time out on
   # the response yet still apply — re-read to confirm before retrying:
   railway variables -s totalreclaw --json | grep -i latest_stable_python
   railway variables -s totalreclaw-production --json | grep -i latest_stable_python
   ```

   Leaving it unset (or stale at a prior version) is safe — the feature is dark
   until configured, so the only cost of forgetting this step is that the
   announcement never fires. Verify with
   `curl -s https://api.totalreclaw.xyz/v1/billing/status | grep latest_stable_python`.

7. **Generate the changelog.** Dispatch `changelog.yml` for the stable
   version (see "Changelog automation" below). It opens a reviewable PR
   with the auto-generated section; review and merge it. This is the
   developer changelog for Python only. It does not replace the "What's
   new" summary from "Before any stable promote" below.

8. **Announce.** GitHub release, Telegram notification, website update.

## Before any stable promote: tidy the changelog and write "What's new"

**Required for every package, before any stable promote or stable publish**
(npm, PyPI, crates.io, `.mcpb` extension). Do it in the release PR or
in a docs PR that merges before you dispatch the stable workflow. Unlike the
git-cliff step, this step can block a release. Do not promote without it.

1. **Tidy the package CHANGELOG section that ships.** The files are
   `python/CHANGELOG.md`, `mcp/CHANGELOG.md`, `skill/plugin/CHANGELOG.md`,
   `rust/totalreclaw-core/CHANGELOG.md`, `rust/totalreclaw-memory/CHANGELOG.md`
   and `skill-nanoclaw/CHANGELOG.md`.
   - The section has the release version and the release date.
   - Nothing that ships is left under `[Unreleased]`.
   - No bullet appears twice. Merge duplicates.
   - The section lists only changes in the version you ship. Work that
     lands later goes in the next section.

2. **Write a short "What's new" summary for users.**
   - 3 to 8 bullets.
   - Plain words, short sentences, active voice.
   - Group by what the user notices (for example "Saving memories",
     "Recall", "Setup").
   - No internal repo links, no private issue numbers, no RC or QA state.
   - If the release only fixes bugs, say which problems are gone.
   - A core release says what it means for people who use the clients, in
     one line if it has no visible change.
   - The [MCP server 3.7.0 release](https://github.com/graphprotocol/totalreclaw/releases/tag/mcp-server-v3.7.0) is the model.

3. **Publish the summary in two places.**
   - Put it at the top of the GitHub release notes, above any other text.
     Link the full package CHANGELOG at the end of the summary. The release
     exists only at or after the stable dispatch, so whoever cuts it pastes
     the same summary in at that moment.
   - Before the dispatch, add it as a new entry at the top of
     [`CHANGELOG-public.md`](../../CHANGELOG-public.md), newest first, with
     the same link.

Check the date against the registry (`npm view <pkg> time --json`, the PyPI
JSON API) before you write it down. If a release ships several packages, write
one entry per package.

## Changelog automation (git-cliff)

`python/CHANGELOG.md` entries are generated from
[Conventional Commits](https://www.conventionalcommits.org/) by
`.github/workflows/changelog.yml` (driven by `cliff.toml`). This replaces
hand-assembling the "what changed" bullet list each release.

**Design — decoupled on purpose.** The workflow is standalone and never runs
inside the publish workflows. A changelog failure can't block a release (the "What's new" step above is separate and required), and
every generated section lands as a normal, reviewable PR. git-cliff renders one
bullet per commit subject; enrich the prose before merging if you like — the
Keep-a-Changelog preamble and all prior entries are preserved (the new section
is spliced in above the first `## [` heading, not blindly prepended).

**Dispatch it after a stable publish:**

```bash
# Normal run (a python-v<prev> tag already exists -> range auto-detected):
gh workflow run changelog.yml -f version=2.4.5

# First run / bootstrap (no python-v* tag exists yet) -> give the lower bound
# explicitly: the tag or SHA where the PREVIOUS stable shipped.
gh workflow run changelog.yml -f version=2.4.5 -f from_ref=<prev-stable-sha>

# Preview only — render to the run's job summary, no file edit, no PR:
gh workflow run changelog.yml -f version=2.4.5 -f from_ref=<sha> -f dry_run=true
```

**Monorepo scoping.** This repo ships several independently-versioned packages
from one history with a shared tag namespace. Two guards keep the python range
honest: a per-package tag namespace (`python-v[0-9]*`, so the plugin's
`v3.3.x` tags can't bound the range) and a path filter (`--include-path
"python/**"`). Other packages reuse the same `cliff.toml` and override both on
the CLI (`-f tag_namespace=...`, `-f package_glob=...`).

**Bootstrap note.** Until a stable publish creates the first `python-v<version>`
tag, `from_ref` is REQUIRED (the workflow fails loud rather than dumping the
whole history). A planned fast-follow tags `python-v<version>` automatically on
stable publish, after which `from_ref` can be omitted.

## Troubleshooting

### RC publish fails mid-matrix

`publish-pypi.yml` has a matrix of 5 wheel builds. If one fails (e.g.
ARM64 linker error), rerun the single failed matrix leg via the Actions
UI. The `publish` job only fires after all `build-wheels` jobs succeed,
so no partial artifacts are shipped.

### QA flags a regression

Don't promote. Patch the bug, land the PR, publish `rc.N+1` (increment
the `rc-number` input). The previous `rc.N` stays on the registry with
the `rc` dist-tag overwritten — users pinning a specific RC still get the
old one, but the `rc` moniker points at the newest RC.

To actively yank a broken RC:

- **npm**: `npm deprecate @totalreclaw/core@2.1.0-rc.1 "superseded by rc.2"`
- **PyPI**: yank via the PyPI web UI (Projects → Manage → Releases →
  "Yank release"). Yanked versions remain installable via explicit pin
  but disappear from normal resolution.
- **crates.io**: `cargo yank --version 2.1.0-rc.1 totalreclaw-core`

### Stable publish fails (formerly "promote fails")

There is no separate promote step to debug — the stable dispatch runs the
exact same `publish-*.yml` job graph as the RC dispatch did, just with
`release-type=stable`. So a stable-publish failure is a normal
`publish-*.yml` failure. Check:

1. Is the checked-in version on `main` the clean stable string, with no
   `-rc.N` / `rcN` suffix? A stable build publishes it unchanged; it never
   reuses the RC's in-workflow version.
2. Is that version already on the registry? npm (the "Guard — refuse to
   republish an existing version" step) and PyPI (the client's same-version
   guard, or the upload itself for `totalreclaw-core`) fail on it. Bump the
   version, which means a new RC, rather than re-dispatch the same one.
3. npm specifically: confirm which auth path the package actually uses.
   `@totalreclaw/core`, `@totalreclaw/mcp-server`, and
   `@totalreclaw/totalreclaw` (the plugin) publish via OIDC Trusted
   Publisher bound to `npm-publish.yml` — no `NODE_AUTH_TOKEN` involved, so
   an expired `NPM_TOKEN` secret is never the cause for those three.
   `@totalreclaw/client` and `@totalreclaw/skill-nanoclaw` still use the
   classic `NODE_AUTH_TOKEN` secret.

### Stable rollback

If a stable release ships and is later discovered to be broken:

- **npm**: `npm deprecate @totalreclaw/core@2.1.0 "broken; use 2.0.5"` —
  users get a warning on install. You cannot unpublish after 72 hours.
- **PyPI**: yank via the web UI. Users on `pip install totalreclaw` (no
  pin) will resolve to the previous version.
- **crates.io**: `cargo yank --version 2.1.0 totalreclaw-core`.

## Manual escape hatches

- **Skip RC for urgent hotfixes.** Every `publish-*.yml` defaults to
  `release-type=rc` (since 2026-11-10, #706), so a stable always needs
  `-f release-type=stable` spelled out. For a true hotfix (e.g. security
  CVE), you can dispatch `release-type=stable` directly with a tested patch. Mark it as a
  hotfix in the announcement so the next feature wave doesn't skip the
  QA gate.
- **Re-running a stable dispatch is not idempotent on npm or PyPI.** Their
  guards fail the job when the version already exists (see "Standard
  flow" step 5); only crates.io treats it as a green no-op. After a
  partial failure, re-dispatch just the packages that did not publish.

## Policy reference

The release-candidate-then-QA gate is MANDATORY per the internal rule in
`totalreclaw-internal/CLAUDE.md` (shipped 2026-04-18, formalized
2026-04-20). See also the QA automation roadmap at
`totalreclaw-internal/docs/plans/2026-04-20-qa-automation-roadmap.md`
for the progression from Phase 1 (manual dispatch) to Phase 3 (auto-promote).
