# Changelog

## [Unreleased]

### Changed
- Raise the viem minimum to 2.57.18.

### Security
- **The client signs only a sponsored call that it built itself.** A write stops, and nothing is signed, if the finished operation has no paymaster address.
