//! Tests for [`super`] (ENC-3): known answers, isolation, tampering, closed state.
//!
//! The root is synthetic (`0x00..=0x1f`); the expected values were computed
//! independently with `cryptography`'s HKDF, stdlib HMAC and libsodium
//! (PyNaCl 1.6.2) `crypto_aead_xchacha20poly1305_ietf_encrypt`.

use super::*;

const VAULT: &str = "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const OTHER_VAULT: &str = "0xb2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2";
const AAD: &[u8] = b"vaults.sealed_bundle:0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1";
const NONCE: [u8; SEAL_NONCE_LEN] = [0x24; SEAL_NONCE_LEN];

/// Synthetic test root: bytes 0x00..=0x1f.
fn root() -> [u8; ROOT_LEN] {
    let mut r = [0u8; ROOT_LEN];
    for (i, b) in r.iter_mut().enumerate() {
        *b = i as u8;
    }
    r
}

fn keyring() -> SealingKeyring {
    SealingKeyring::from_root(&root()).unwrap()
}

fn other_keyring() -> SealingKeyring {
    SealingKeyring::from_root(&[0x42; ROOT_LEN]).unwrap()
}

#[test]
fn test_known_answer_derivations() {
    let k = keyring();
    assert_eq!(k.root_id().unwrap(), "74d40dc64c4cc128");
    assert_eq!(k.vault_hash(VAULT).unwrap(), "e080126a56e7cc18");
    assert_eq!(hex::encode(k.row_mac(b"row").unwrap()), "37791e1925370a7640bb40cd6297ef9bcc6551207c7c5095e34a3ebb14555e4b");
    assert_eq!(hex::encode(k.token_mac(b"row").unwrap()), "a98d6810ca3ccf4f7245113fb2a293257913ed2fe8f2e8169c642619fe77b995");
}

#[test]
fn test_codes_depend_on_root_purpose_and_message() {
    let k = keyring();
    assert_ne!(k.row_mac(b"row").unwrap(), k.token_mac(b"row").unwrap());
    assert_ne!(k.row_mac(b"row").unwrap(), k.row_mac(b"ro").unwrap());
    assert_ne!(k.row_mac(b"row").unwrap(), other_keyring().row_mac(b"row").unwrap());
    assert_ne!(k.token_mac(b"row").unwrap(), other_keyring().token_mac(b"row").unwrap());
}

#[test]
fn test_known_answer_sealed_blobs() {
    let k = keyring();
    let vault = k.seal_with_nonce(Scope::Vault(VAULT), b"sealed bundle", AAD, &NONCE).unwrap();
    assert_eq!(
        hex::encode(&vault),
        "01242424242424242424242424242424242424242424242424e4fb1c4f6431a2fff42e94821417fdc4cdd2328206fdd3d8ba311bbf2b"
    );
    let instance = k.seal_with_nonce(Scope::Instance, b"instance secret", b"aad", &NONCE).unwrap();
    assert_eq!(
        hex::encode(&instance),
        "01242424242424242424242424242424242424242424242424f6cc49e7173b7477b31ebb407a90dc2bb68bd33f21e71194a43e5fd31c5966"
    );
    let snapshot = k.seal_with_nonce(Scope::Snapshot, b"snapshot chunk", b"aad", &NONCE).unwrap();
    assert_eq!(
        hex::encode(&snapshot),
        "0124242424242424242424242424242424242424242424242429fe61774c10760d6bb5c631d31fec3e909bfb65fc9517355cabaf755a57"
    );
    assert_eq!(k.open_vault(VAULT, &vault, AAD).unwrap().as_slice(), b"sealed bundle");
    assert_eq!(k.open_instance(&instance, b"aad").unwrap().as_slice(), b"instance secret");
    assert_eq!(k.open_snapshot(&snapshot, b"aad").unwrap().as_slice(), b"snapshot chunk");
}

#[test]
fn test_round_trip_uses_a_fresh_nonce() {
    let k = keyring();
    let a = k.seal_vault(VAULT, b"same plaintext", AAD).unwrap();
    let b = k.seal_vault(VAULT, b"same plaintext", AAD).unwrap();
    assert_ne!(a, b);
    assert_eq!(a.len(), SEAL_OVERHEAD + b"same plaintext".len());
    assert_eq!(k.open_vault(VAULT, &a, AAD).unwrap().as_slice(), b"same plaintext");
    assert_eq!(k.open_vault(VAULT, &b, AAD).unwrap().as_slice(), b"same plaintext");
    let empty = k.seal_instance(b"", b"aad").unwrap();
    assert_eq!(empty.len(), SEAL_OVERHEAD);
    assert!(k.open_instance(&empty, b"aad").unwrap().is_empty());
}

#[test]
fn test_same_root_opens_after_restart_and_wrong_root_fails() {
    let sealed = keyring().seal_vault(VAULT, b"bundle", AAD).unwrap();
    // A fresh keyring from the same root is what a restart produces.
    assert_eq!(keyring().open_vault(VAULT, &sealed, AAD).unwrap().as_slice(), b"bundle");
    assert_eq!(other_keyring().open_vault(VAULT, &sealed, AAD).err(), Some(SealError::SealOpenFailed));
    let snap = keyring().seal_snapshot(b"chunk", b"aad").unwrap();
    assert_eq!(other_keyring().open_snapshot(&snap, b"aad").err(), Some(SealError::SealOpenFailed));
}

#[test]
fn test_scopes_are_isolated() {
    let k = keyring();
    let vault = k.seal_vault(VAULT, b"x", b"aad").unwrap();
    assert_eq!(k.open_vault(OTHER_VAULT, &vault, b"aad").err(), Some(SealError::SealOpenFailed));
    assert_eq!(k.open_instance(&vault, b"aad").err(), Some(SealError::SealOpenFailed));
    assert_eq!(k.open_snapshot(&vault, b"aad").err(), Some(SealError::SealOpenFailed));
    let instance = k.seal_instance(b"x", b"aad").unwrap();
    assert_eq!(k.open_snapshot(&instance, b"aad").err(), Some(SealError::SealOpenFailed));
    assert_eq!(k.open_vault(VAULT, &instance, b"aad").err(), Some(SealError::SealOpenFailed));
}

#[test]
fn test_aad_is_bound_and_required() {
    let k = keyring();
    let sealed = k.seal_vault(VAULT, b"x", AAD).unwrap();
    assert_eq!(k.open_vault(VAULT, &sealed, b"vaults.sealed_bundle:other").err(), Some(SealError::SealOpenFailed));
    assert_eq!(k.seal_vault(VAULT, b"x", b"").err(), Some(SealError::InvalidAad));
    assert_eq!(k.open_vault(VAULT, &sealed, b"").err(), Some(SealError::InvalidAad));
    let long = vec![b'a'; MAX_AAD_LEN + 1];
    assert_eq!(k.seal_instance(b"x", &long).err(), Some(SealError::InvalidAad));
    assert!(k.seal_instance(b"x", &long[..MAX_AAD_LEN]).is_ok());
}

#[test]
fn test_tampering_truncation_and_version() {
    let k = keyring();
    let sealed = k.seal_vault(VAULT, b"bundle", AAD).unwrap();
    for i in 1..sealed.len() {
        let mut t = sealed.clone();
        t[i] ^= 0x01;
        assert_eq!(k.open_vault(VAULT, &t, AAD).err(), Some(SealError::SealOpenFailed), "byte {i}");
    }
    let mut wrong_version = sealed.clone();
    wrong_version[0] = 0x02;
    assert_eq!(k.open_vault(VAULT, &wrong_version, AAD).err(), Some(SealError::SealMalformed));
    assert_eq!(k.open_vault(VAULT, &sealed[..SEAL_OVERHEAD - 1], AAD).err(), Some(SealError::SealMalformed));
    assert_eq!(k.open_vault(VAULT, &sealed[..sealed.len() - 1], AAD).err(), Some(SealError::SealOpenFailed));
    assert_eq!(k.open_vault(VAULT, b"", AAD).err(), Some(SealError::SealMalformed));
}

#[test]
fn test_invalid_roots_and_vault_ids() {
    assert_eq!(SealingKeyring::from_root(&[7u8; 31]).err(), Some(SealError::InvalidRoot));
    assert_eq!(SealingKeyring::from_root(&[7u8; 33]).err(), Some(SealError::InvalidRoot));
    assert_eq!(SealingKeyring::from_root(&[0u8; 32]).err(), Some(SealError::InvalidRoot));
    let k = keyring();
    for bad in [
        "0xA1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a",
        "0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        "0xg1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        "instance",
        "snapshot",
        "",
    ] {
        assert_eq!(k.seal_vault(bad, b"x", b"aad").err(), Some(SealError::InvalidVaultId), "{bad}");
        assert_eq!(k.open_vault(bad, &[1u8; 64], b"aad").err(), Some(SealError::InvalidVaultId), "{bad}");
        assert_eq!(k.vault_hash(bad).err(), Some(SealError::InvalidVaultId), "{bad}");
    }
}

#[test]
fn test_plaintext_cap() {
    let k = keyring();
    let big = vec![0u8; MAX_PLAINTEXT_LEN + 1];
    assert_eq!(k.seal_snapshot(&big, b"aad").err(), Some(SealError::InvalidPlaintext));
    // A 1 MiB snapshot chunk (the enclave's default) seals and opens.
    let sealed = k.seal_snapshot(&big[..1024 * 1024], b"aad").unwrap();
    assert_eq!(k.open_snapshot(&sealed, b"aad").unwrap().len(), 1024 * 1024);
    let mut long = vec![0u8; MAX_PLAINTEXT_LEN + SEAL_OVERHEAD + 1];
    long[0] = SEAL_VERSION;
    assert_eq!(k.open_instance(&long, b"a").unwrap_err(), SealError::SealMalformed);
}

#[test]
fn test_vault_hash_is_keyed_and_stable() {
    let a = keyring().vault_hash(VAULT).unwrap();
    assert_eq!(a.len(), 16);
    assert!(a.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)));
    assert_eq!(keyring().vault_hash(VAULT).unwrap(), a);
    assert_ne!(other_keyring().vault_hash(VAULT).unwrap(), a);
    assert_ne!(keyring().vault_hash(OTHER_VAULT).unwrap(), a);
}

#[test]
fn test_closed_keyring_refuses_everything() {
    let mut k = keyring();
    let sealed = k.seal_vault(VAULT, b"x", b"aad").unwrap();
    k.close();
    k.close();
    assert!(k.is_closed());
    let closed = Some(SealError::KeyringClosed);
    assert_eq!(k.seal_vault(VAULT, b"x", b"aad").err(), closed);
    assert_eq!(k.open_vault(VAULT, &sealed, b"aad").err(), closed);
    assert_eq!(k.seal_vault("bad", b"x", b"").err(), closed);
    assert_eq!(k.seal_instance(b"x", b"aad").err(), closed);
    assert_eq!(k.open_instance(&sealed, b"aad").err(), closed);
    assert_eq!(k.seal_snapshot(b"x", b"aad").err(), closed);
    assert_eq!(k.open_snapshot(&sealed, b"aad").err(), closed);
    assert_eq!(k.vault_hash(VAULT).err(), closed);
    assert_eq!(k.row_mac(b"x").err(), closed);
    assert_eq!(k.token_mac(b"x").err(), closed);
    assert_eq!(k.root_id().err(), closed);
}

#[test]
fn test_debug_and_errors_leak_nothing() {
    let k = keyring();
    assert_eq!(format!("{k:?}"), "SealingKeyring { closed: false }");
    let root_hex = hex::encode(root());
    let errors = [
        SealError::InvalidRoot,
        SealError::InvalidVaultId,
        SealError::InvalidAad,
        SealError::InvalidPlaintext,
        SealError::SealMalformed,
        SealError::SealOpenFailed,
        SealError::KeyringClosed,
    ];
    for e in errors {
        let text = e.to_string();
        assert!(text.starts_with(&format!("{}: ", e.code())), "{text}");
        assert!(!text.contains(&root_hex[..8]) && !text.contains(VAULT) && !text.contains("0xa1"), "{text}");
    }
    let codes: Vec<&str> = errors.iter().map(|e| e.code()).collect();
    assert_eq!(
        codes,
        [
            "invalid_root",
            "invalid_vault_id",
            "invalid_aad",
            "invalid_plaintext",
            "seal_malformed",
            "seal_open_failed",
            "keyring_closed"
        ]
    );
}
