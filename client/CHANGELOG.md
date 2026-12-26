# Changelog

## [Unreleased]

### Changed
- The embedding model is downloaded at one fixed version. Files that are already there are used as before.
- `@huggingface/transformers` must be 4.3.2 or newer, so that a failed download can be tried again.
- A failed download of the model on first use no longer ends the program.

### Fixed
- On-chain writes work after a clean install with a recent npm. The package now lists `tslib`, which `permissionless` needs and does not declare.

## [1.4.0] - 2026-12-23

Changes since 1.3.0.

### Changed
- `recall()` returns up to 16 results by default (was 8). `applyMMR` uses the same default ([#733](https://github.com/graphprotocol/totalreclaw/pull/733)).
- `DEFAULT_CHAIN_ID` is 100 (Gnosis mainnet), was 84532 (Base Sepolia). It applies only when you pass no chain id ([#656](https://github.com/graphprotocol/totalreclaw/pull/656)).
- Errors that the library raised as a plain `Error` are now `TotalReclawError` with a code. It is a subclass of `Error`. A new code, `CREDENTIAL_STORE_UNAVAILABLE`, reports a missing OS keychain ([#475](https://github.com/graphprotocol/totalreclaw/pull/475)).
- Raise the viem minimum to 2.57.18 ([#971](https://github.com/graphprotocol/totalreclaw/pull/971)).

### Removed
- The index files `dist/cache` and `dist/recovery`. The package entry point did not export them. A deep import of one of these two paths must name the file, for example `dist/cache/hot-cache` ([#475](https://github.com/graphprotocol/totalreclaw/pull/475)).

### Security
- **The client signs only a sponsored call that it built itself.** A write stops, and nothing is signed, if the finished operation has no paymaster address ([#991](https://github.com/graphprotocol/totalreclaw/pull/991)).

### Documentation
- The README quick start now runs against a self-hosted server, and its links work on npm ([#731](https://github.com/graphprotocol/totalreclaw/pull/731)).
