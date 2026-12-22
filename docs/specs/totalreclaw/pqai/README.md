# PQAI implementation specs

Status: approved for implementation, 2026-12-22. Parent document: [`../pqai-crypto-plan.md`](../pqai-crypto-plan.md).

Implementation specs are written to be built without guessing. Design notes record a direction and the reasons for the timing; they are not build specs.

| Issue | File | Kind | Before launch? |
|---|---|---|---|
| [#926](https://github.com/graphprotocol/totalreclaw/issues/926) | [926-bip39-checksum.md](926-bip39-checksum.md) | Implementation spec | Yes |
| [#927](https://github.com/graphprotocol/totalreclaw/issues/927) | [927-self-hosted-keywords-doc.md](927-self-hosted-keywords-doc.md) | Implementation spec (docs only); §7 is code ([#943](https://github.com/graphprotocol/totalreclaw/issues/943)) | Yes; #943 is a launch blocker |
| [#925](https://github.com/graphprotocol/totalreclaw/issues/925) | [925-python-hybrid-tls.md](925-python-hybrid-tls.md) | Implementation spec | Yes |
| [#923](https://github.com/graphprotocol/totalreclaw/issues/923) | [923-pair-seal-in-core.md](923-pair-seal-in-core.md) | Implementation spec | Yes |
| [#922](https://github.com/graphprotocol/totalreclaw/issues/922) | [922-pair-seal-v3.md](922-pair-seal-v3.md) | Implementation spec | Core and gateway: yes. `v3` becomes the default once the relay supports it (spec §10) |
| [#924](https://github.com/graphprotocol/totalreclaw/issues/924) | [924-agent-host-keys.md](924-agent-host-keys.md) | Design note | Options A, B and G (#945): yes. The rest: after launch |
| [#921](https://github.com/graphprotocol/totalreclaw/issues/921) | [921-client-side-index.md](921-client-side-index.md) | Design note | No |

Build order: 926, 927, 925 (independent, small) → 923 → 922.

Rules that apply to every spec here:

- **Core first.** Logic goes into `rust/totalreclaw-core/`. Then the WASM binding, then the PyO3 binding, then thin client adapters (CLAUDE.md, "Architectural Principle").
- **Parity fixtures.** Shared vectors live in `tests/parity/fixtures/`, with a generator script next to them. The Rust, WASM and Python legs all read the same file.
- **E2E before done.** A change is not done until it is validated end to end against staging (`api-staging.totalreclaw.xyz`, never production).
- **No secrets in logs.** Phrases, keys, PSKs, shared secrets and plaintext payloads are never logged, printed or returned in errors. Error messages name the failing check, not the value.
- **Relay changes are described by interface only.** The relay is a separate repository. These specs state what a client sends and expects; the relay side is implemented there.
