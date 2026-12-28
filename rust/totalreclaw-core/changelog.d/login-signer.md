### Added

- Owner-signed sign-in to the managed relay (feature `managed`): `loginMessage`, `loginDigest`, `signLogin`, `recoverLoginSigner` (WASM) and `login_message`, `login_digest`, `sign_login`, `recover_login_signer` (PyO3). `signLogin` / `sign_login` take the configured relay URL and refuse a challenge for another host.
