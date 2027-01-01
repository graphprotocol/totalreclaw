//! Enclave app sealing (ENC-3).
//!
//! The enclave seals its sensitive SQLite columns and its database snapshots
//! with XChaCha20-Poly1305. Every key is derived from one 32-byte root: the
//! NEAR MPC CKD root in staging and production (ENC-11), a public
//! deterministic test root in `ENCLAVE_ENV=dev`. The root and every derived
//! key stay inside this module, in buffers that are wiped. This does not cover
//! the working state of the HKDF, HMAC and SHA-256 crates: they do not wipe it,
//! so traces can stay on the stack until other calls overwrite them. Python holds an opaque
//! [`SealingKeyring`] (bound as `totalreclaw_core.SealingKeyring`) and gets
//! back only sealed blobs, opened plaintext, message authentication codes, a
//! 16-hex audit hash and a 16-hex root id.
//!
//! # Key hierarchy
//!
//! Every key is `HKDF-SHA256(ikm = root, salt = none, info)`, 32 bytes:
//!
//! | Key | `info` | Used for |
//! |---|---|---|
//! | per-vault sealing | `"tr-enclave-seal-v1" ‖ vault_id` | `vaults.sealed_bundle`, `conversations.sealed_slot`, `ingest_queue.sealed_payload` |
//! | per-instance sealing | `"tr-enclave-seal-v1" ‖ "instance"` | enclave-wide secrets that are not a vault's |
//! | snapshot sealing | `"tr-enclave-seal-v1" ‖ "snapshot"` | sealed database snapshots |
//! | audit | `"tr-enclave-audit-v1"` | HMAC-SHA256 key for `audit_log.vault_hash` |
//! | row codes | `"tr-enclave-row-mac-v1"` | HMAC-SHA256 key for database rows that grant access |
//! | token codes | `"tr-enclave-token-mac-v1"` | HMAC-SHA256 key for values the service calculates instead of storing |
//! | root id | `"tr-enclave-root-id-v1"` | first 8 bytes, hex: a public fingerprint of the root |
//!
//! `vault_id` must be `0x` followed by 40 lowercase hex characters, so a
//! vault's `info` can never equal the `"instance"` or `"snapshot"` one.
//!
//! # Sealed blob, version 1
//!
//! `0x01 ‖ nonce(24) ‖ XChaCha20-Poly1305(key, nonce, plaintext, aad = 0x01 ‖ caller_aad)`
//! (ciphertext followed by the 16-byte tag), so 41 bytes of overhead. The
//! nonce comes from the OS CSPRNG (`OsRng`). The caller's `aad` (1 to 1024
//! bytes) names the table, column and row, so a blob moved to another row or
//! column does not open.
//!
//! Changing a label, the blob layout or the derivation makes every sealed
//! row and snapshot unreadable. The known-answer tests pin all three; they
//! were cross-checked against libsodium (PyNaCl 1.6.2) and `cryptography`'s
//! HKDF when this module was written.

use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, RngCore};
use sha2::Sha256;
use zeroize::Zeroizing;

/// Length of the sealing root.
pub const ROOT_LEN: usize = 32;
/// First byte of every sealed blob.
pub const SEAL_VERSION: u8 = 0x01;
/// XChaCha20 nonce length.
pub const SEAL_NONCE_LEN: usize = 24;
/// Poly1305 tag length.
pub const SEAL_TAG_LEN: usize = 16;
/// Bytes a sealed blob adds to its plaintext: version + nonce + tag.
pub const SEAL_OVERHEAD: usize = 1 + SEAL_NONCE_LEN + SEAL_TAG_LEN;
/// Length of an authentication code.
pub const MAC_LEN: usize = 32;
/// Largest caller `aad`.
pub const MAX_AAD_LEN: usize = 1024;
/// Largest plaintext one call seals (snapshots are chunked below this).
pub const MAX_PLAINTEXT_LEN: usize = 16 * 1024 * 1024;

const SEAL_INFO: &[u8] = b"tr-enclave-seal-v1";
const INSTANCE_LABEL: &[u8] = b"instance";
const SNAPSHOT_LABEL: &[u8] = b"snapshot";
const AUDIT_INFO: &[u8] = b"tr-enclave-audit-v1";
const ROW_MAC_INFO: &[u8] = b"tr-enclave-row-mac-v1";
const TOKEN_MAC_INFO: &[u8] = b"tr-enclave-token-mac-v1";
const ROOT_ID_INFO: &[u8] = b"tr-enclave-root-id-v1";

/// Sealing errors. `Display` is `"<code>: <message>"`; both are fixed
/// strings, so an error never carries a key, a vault id or plaintext.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SealError {
    InvalidRoot,
    InvalidVaultId,
    InvalidAad,
    InvalidPlaintext,
    SealMalformed,
    SealOpenFailed,
    KeyringClosed,
}

impl SealError {
    /// Stable snake_case code (the text before the first colon in Python).
    pub fn code(&self) -> &'static str {
        match self {
            SealError::InvalidRoot => "invalid_root",
            SealError::InvalidVaultId => "invalid_vault_id",
            SealError::InvalidAad => "invalid_aad",
            SealError::InvalidPlaintext => "invalid_plaintext",
            SealError::SealMalformed => "seal_malformed",
            SealError::SealOpenFailed => "seal_open_failed",
            SealError::KeyringClosed => "keyring_closed",
        }
    }

    /// Fixed, developer-facing message.
    pub fn message(&self) -> &'static str {
        match self {
            SealError::InvalidRoot => "the sealing root must be 32 bytes and not all zero",
            SealError::InvalidVaultId => "vault_id must be 0x followed by 40 lowercase hex characters",
            SealError::InvalidAad => "aad must be 1 to 1024 bytes",
            SealError::InvalidPlaintext => "plaintext exceeds 16 MiB",
            SealError::SealMalformed => "sealed value has a wrong length or an unknown version",
            SealError::SealOpenFailed => {
                "sealed value failed authentication (wrong root, scope or aad, or tampered)"
            }
            SealError::KeyringClosed => "the sealing keyring is closed",
        }
    }
}

impl fmt::Display for SealError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code(), self.message())
    }
}

impl std::error::Error for SealError {}

#[derive(Clone, Copy)]
enum Scope<'a> {
    Vault(&'a str),
    Instance,
    Snapshot,
}

fn check_vault_id(vault_id: &str) -> Result<(), SealError> {
    let b = vault_id.as_bytes();
    let ok = b.len() == 42
        && b.starts_with(b"0x")
        && b[2..].iter().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c));
    if ok {
        Ok(())
    } else {
        Err(SealError::InvalidVaultId)
    }
}

fn check_aad(aad: &[u8]) -> Result<(), SealError> {
    if aad.is_empty() || aad.len() > MAX_AAD_LEN {
        Err(SealError::InvalidAad)
    } else {
        Ok(())
    }
}

fn full_aad(aad: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + aad.len());
    out.push(SEAL_VERSION);
    out.extend_from_slice(aad);
    out
}

/// The enclave's sealing keys, held as one zeroizing root.
///
/// No `Clone`; `Debug` shows only whether the keyring is closed. Every
/// method re-derives the key it needs (two HMAC-SHA256 calls) and wipes it
/// on return, so the root is the only long-lived secret.
pub struct SealingKeyring {
    root: Option<Zeroizing<[u8; ROOT_LEN]>>,
}

impl fmt::Debug for SealingKeyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "SealingKeyring {{ closed: {} }}", self.is_closed())
    }
}

impl SealingKeyring {
    /// Copy `root` into a zeroizing buffer. The caller wipes its own copy.
    pub fn from_root(root: &[u8]) -> Result<Self, SealError> {
        if root.len() != ROOT_LEN || root.iter().all(|&b| b == 0) {
            return Err(SealError::InvalidRoot);
        }
        let mut held = Zeroizing::new([0u8; ROOT_LEN]);
        held.copy_from_slice(root);
        Ok(Self { root: Some(held) })
    }

    fn root(&self) -> Result<&[u8; ROOT_LEN], SealError> {
        self.root.as_deref().ok_or(SealError::KeyringClosed)
    }

    fn derive(&self, info: &[&[u8]]) -> Result<Zeroizing<[u8; 32]>, SealError> {
        let hk = Hkdf::<Sha256>::new(None, self.root()?);
        let mut okm = Zeroizing::new([0u8; 32]);
        hk.expand_multi_info(info, okm.as_mut())
            .expect("32 bytes is a valid HKDF-SHA256 output length");
        Ok(okm)
    }

    fn scope_key(&self, scope: Scope<'_>) -> Result<Zeroizing<[u8; 32]>, SealError> {
        self.root()?;
        match scope {
            Scope::Vault(vault_id) => {
                check_vault_id(vault_id)?;
                self.derive(&[SEAL_INFO, vault_id.as_bytes()])
            }
            Scope::Instance => self.derive(&[SEAL_INFO, INSTANCE_LABEL]),
            Scope::Snapshot => self.derive(&[SEAL_INFO, SNAPSHOT_LABEL]),
        }
    }

    fn seal_scoped(&self, scope: Scope<'_>, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, SealError> {
        // Straight from the OS CSPRNG (not the thread-local generator).
        let mut nonce = [0u8; SEAL_NONCE_LEN];
        OsRng.fill_bytes(&mut nonce);
        self.seal_with_nonce(scope, plaintext, aad, &nonce)
    }

    fn seal_with_nonce(
        &self,
        scope: Scope<'_>,
        plaintext: &[u8],
        aad: &[u8],
        nonce: &[u8; SEAL_NONCE_LEN],
    ) -> Result<Vec<u8>, SealError> {
        let key = self.scope_key(scope)?;
        check_aad(aad)?;
        if plaintext.len() > MAX_PLAINTEXT_LEN {
            return Err(SealError::InvalidPlaintext);
        }
        let cipher = XChaCha20Poly1305::new(Key::from_slice(key.as_ref()));
        let ciphertext = cipher
            .encrypt(XNonce::from_slice(nonce), Payload { msg: plaintext, aad: &full_aad(aad) })
            .map_err(|_| SealError::InvalidPlaintext)?;
        let mut out = Vec::with_capacity(1 + SEAL_NONCE_LEN + ciphertext.len());
        out.push(SEAL_VERSION);
        out.extend_from_slice(nonce);
        out.extend_from_slice(&ciphertext);
        Ok(out)
    }

    fn open_scoped(&self, scope: Scope<'_>, sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
        let key = self.scope_key(scope)?;
        check_aad(aad)?;
        if !(SEAL_OVERHEAD..=MAX_PLAINTEXT_LEN + SEAL_OVERHEAD).contains(&sealed.len())
            || sealed[0] != SEAL_VERSION
        {
            return Err(SealError::SealMalformed);
        }
        let (nonce, ciphertext) = sealed[1..].split_at(SEAL_NONCE_LEN);
        let cipher = XChaCha20Poly1305::new(Key::from_slice(key.as_ref()));
        cipher
            .decrypt(XNonce::from_slice(nonce), Payload { msg: ciphertext, aad: &full_aad(aad) })
            .map(Zeroizing::new)
            .map_err(|_| SealError::SealOpenFailed)
    }

    /// Seal under the per-vault key for `vault_id`.
    pub fn seal_vault(&self, vault_id: &str, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, SealError> {
        self.seal_scoped(Scope::Vault(vault_id), plaintext, aad)
    }

    /// Open a blob from [`SealingKeyring::seal_vault`].
    pub fn open_vault(&self, vault_id: &str, sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
        self.open_scoped(Scope::Vault(vault_id), sealed, aad)
    }

    /// Seal under the per-instance key.
    pub fn seal_instance(&self, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, SealError> {
        self.seal_scoped(Scope::Instance, plaintext, aad)
    }

    /// Open a blob from [`SealingKeyring::seal_instance`].
    pub fn open_instance(&self, sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
        self.open_scoped(Scope::Instance, sealed, aad)
    }

    /// Seal one snapshot chunk under the snapshot key.
    pub fn seal_snapshot(&self, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, SealError> {
        self.seal_scoped(Scope::Snapshot, plaintext, aad)
    }

    /// Open a chunk from [`SealingKeyring::seal_snapshot`].
    pub fn open_snapshot(&self, sealed: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, SealError> {
        self.open_scoped(Scope::Snapshot, sealed, aad)
    }

    /// `audit_log.vault_hash`: the first 8 bytes of
    /// `HMAC-SHA256(audit key, vault_id)` as 16 lowercase hex characters.
    /// Stable for one root; unlinkable to the address without the root.
    pub fn vault_hash(&self, vault_id: &str) -> Result<String, SealError> {
        self.root()?;
        check_vault_id(vault_id)?;
        Ok(hex::encode(&self.mac(AUDIT_INFO, vault_id.as_bytes())?[..8]))
    }

    fn mac(&self, info: &[u8], message: &[u8]) -> Result<[u8; MAC_LEN], SealError> {
        let key = self.derive(&[info])?;
        let mut mac =
            <Hmac<Sha256> as Mac>::new_from_slice(key.as_ref()).expect("HMAC key length is always valid");
        mac.update(message);
        Ok(mac.finalize().into_bytes().into())
    }

    /// Authentication code of a database row. The caller encodes the table
    /// and every column without ambiguity, and compares in constant time.
    pub fn row_mac(&self, message: &[u8]) -> Result<[u8; MAC_LEN], SealError> {
        self.mac(ROW_MAC_INFO, message)
    }

    /// A value only this root can calculate from `message`.
    pub fn token_mac(&self, message: &[u8]) -> Result<[u8; MAC_LEN], SealError> {
        self.mac(TOKEN_MAC_INFO, message)
    }

    /// Public 16-hex fingerprint of the root, for logs and snapshot headers.
    pub fn root_id(&self) -> Result<String, SealError> {
        let okm = self.derive(&[ROOT_ID_INFO])?;
        Ok(hex::encode(&okm[..8]))
    }

    /// Wipe the root. Idempotent; every other method then fails with
    /// [`SealError::KeyringClosed`].
    pub fn close(&mut self) {
        self.root = None;
    }

    pub fn is_closed(&self) -> bool {
        self.root.is_none()
    }
}

#[cfg(test)]
mod tests;
