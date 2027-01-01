//! Session keys of a `TotalReclawAccount`: extra keys that the owner adds on the
//! chain, each limited to one target contract and an end date
//! (`contracts/account/contracts/ISessionKeys.sol`).
//!
//! Pure computation, like [`crate::userop`]: call data for the account calls,
//! decoding of the reads, and the signature of a session key's UserOp. The
//! network calls belong to the caller.
//!
//! **A session key's signature is not the owner's.** It is over the UserOp hash
//! itself, with no EIP-191 prefix, and the operation must use the key's own
//! nonce counter and name a paymaster. [`sign_session_userop`] refuses anything
//! else, which the account would refuse on the chain.

use alloy_primitives::{Address, U256};
use alloy_sol_types::{sol, SolCall};

use crate::userop::{executeCall, hash_userop, UserOperationV7};
use crate::{Error, Result};

sol! {
    struct Entry { address key; address target; uint48 validUntil; }

    function addSessionKey(address key, address target, uint48 validUntil);
    function revokeSessionKey(address key);
    function getSessionKeys() returns (Entry[] entries);
    function getSessionKey(address key) returns (address target, uint48 validUntil, bool revoked);
    function upgradeToAndCall(address newImplementation, bytes data);
    function createAccount(address owner, uint256 salt);
    function getNonce(address sender, uint192 key) returns (uint256 nonce);
}

/// One entry of the account's key list.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionKeyEntry {
    /// EIP-55 address of the key.
    pub key: String,
    /// The one contract the key may call.
    pub target: String,
    /// The last second (Unix time) at which the key works. An entry past it
    /// stays listed until it is revoked or replaced.
    pub valid_until: u64,
}

/// What the account holds about one key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionKeyState {
    /// Zero address when the key is not listed.
    pub target: String,
    pub valid_until: u64,
    pub revoked: bool,
}

fn address(value: &str, field: &str) -> Result<Address> {
    value
        .parse()
        .map_err(|_| Error::InvalidInput(format!("invalid {field} address")))
}

/// `execute(account, 0, data)`: a call of the account to itself.
fn self_call(account: &str, data: Vec<u8>) -> Result<Vec<u8>> {
    Ok(executeCall {
        dest: address(account, "account")?,
        value: U256::ZERO,
        data: data.into(),
    }
    .abi_encode())
}

fn add_data(key: &str, target: &str, valid_until: u64) -> Result<Vec<u8>> {
    let valid_until = valid_until
        .try_into()
        .map_err(|_| Error::InvalidInput("end date does not fit 48 bits".into()))?;
    Ok(addSessionKeyCall {
        key: address(key, "key")?,
        target: address(target, "target")?,
        validUntil: valid_until,
    }
    .abi_encode())
}

/// Call data of a UserOp that adds a key to an upgraded account.
pub fn encode_add_session_key(
    account: &str,
    key: &str,
    target: &str,
    valid_until: u64,
) -> Result<Vec<u8>> {
    self_call(account, add_data(key, target, valid_until)?)
}

/// Call data of a UserOp that upgrades the account and adds the first key in
/// one step. `upgradeToAndCall` cannot be the call data of the UserOp itself:
/// the account accepts the added key only from the owner or from itself.
pub fn encode_upgrade_and_add_session_key(
    account: &str,
    implementation: &str,
    key: &str,
    target: &str,
    valid_until: u64,
) -> Result<Vec<u8>> {
    let upgrade = upgradeToAndCallCall {
        newImplementation: address(implementation, "implementation")?,
        data: add_data(key, target, valid_until)?.into(),
    };
    self_call(account, upgrade.abi_encode())
}

/// Call data of a UserOp that revokes a key, for ever.
pub fn encode_revoke_session_key(account: &str, key: &str) -> Result<Vec<u8>> {
    let revoke = revokeSessionKeyCall {
        key: address(key, "key")?,
    };
    self_call(account, revoke.abi_encode())
}

/// Factory data of a UserOp whose account does not exist yet
/// (`createAccount(owner, 0)` of [`crate::userop::SIMPLE_ACCOUNT_FACTORY`]).
pub fn encode_create_account(owner: &str) -> Result<Vec<u8>> {
    Ok(createAccountCall {
        owner: address(owner, "owner")?,
        salt: U256::ZERO,
    }
    .abi_encode())
}

/// `eth_call` data for the account's key list. The call reverts on an account
/// that is not upgraded.
pub fn encode_get_session_keys() -> Vec<u8> {
    getSessionKeysCall {}.abi_encode()
}

/// Decode the answer to [`encode_get_session_keys`].
pub fn decode_session_keys(answer: &[u8]) -> Result<Vec<SessionKeyEntry>> {
    let entries = getSessionKeysCall::abi_decode_returns_validate(answer)
        .map_err(|_| Error::Parse("not a session key list".into()))?;
    Ok(entries
        .into_iter()
        .map(|e| SessionKeyEntry {
            key: e.key.to_string(),
            target: e.target.to_string(),
            valid_until: e.validUntil.to::<u64>(),
        })
        .collect())
}

/// `eth_call` data for the account's entry of one key.
pub fn encode_get_session_key(key: &str) -> Result<Vec<u8>> {
    Ok(getSessionKeyCall {
        key: address(key, "key")?,
    }
    .abi_encode())
}

/// Decode the answer to [`encode_get_session_key`].
pub fn decode_session_key(answer: &[u8]) -> Result<SessionKeyState> {
    let entry = getSessionKeyCall::abi_decode_returns_validate(answer)
        .map_err(|_| Error::Parse("not a session key entry".into()))?;
    Ok(SessionKeyState {
        target: entry.target.to_string(),
        valid_until: entry.validUntil.to::<u64>(),
        revoked: entry.revoked,
    })
}

/// `eth_call` data for `EntryPoint.getNonce` on the key's own counter, whose
/// number is the key's address. The answer is the nonce of the next UserOp.
pub fn encode_session_nonce_call(account: &str, key: &str) -> Result<Vec<u8>> {
    let counter = U256::from_be_slice(address(key, "key")?.as_slice());
    Ok(getNonceCall {
        sender: address(account, "account")?,
        key: counter.to(),
    }
    .abi_encode())
}

/// Sign a UserOp with a session key: 65 bytes `r, s, v` over the UserOp hash.
///
/// Refuses an operation whose nonce is not on the key's own counter or that
/// names no paymaster.
pub fn sign_session_userop(
    userop: &UserOperationV7,
    entrypoint: &str,
    chain_id: u64,
    private_key: &[u8; 32],
) -> Result<Vec<u8>> {
    use k256::ecdsa::SigningKey;

    let signing_key = SigningKey::from_bytes(private_key.into())
        .map_err(|_| Error::Crypto("invalid signing key".into()))?;
    let point = signing_key.verifying_key().to_encoded_point(false);
    let signer = Address::from_raw_public_key(&point.as_bytes()[1..]);

    let nonce = userop.nonce.strip_prefix("0x").unwrap_or(&userop.nonce);
    let nonce = U256::from_str_radix(nonce, 16)
        .ok()
        .filter(|_| !nonce.is_empty())
        .ok_or_else(|| Error::InvalidInput("the nonce is not a hex number".into()))?;
    if nonce >> 64 != U256::from_be_slice(signer.as_slice()) {
        return Err(Error::InvalidInput(
            "the nonce is not on the session key's own counter".into(),
        ));
    }

    let paymaster = userop.paymaster.as_deref().and_then(|p| p.parse::<Address>().ok());
    if !paymaster.is_some_and(|p| p != Address::ZERO) {
        return Err(Error::InvalidInput(
            "a session key signs only an operation with a paymaster".into(),
        ));
    }

    let hash = hash_userop(userop, entrypoint, chain_id)?;
    let (signature, recovery_id) = signing_key
        .sign_prehash_recoverable(&hash)
        .map_err(|_| Error::Crypto("signing failed".into()))?;
    let mut out = signature.to_bytes().to_vec();
    out.push(27 + recovery_id.to_byte());
    Ok(out)
}

#[cfg(test)]
#[path = "session_keys_tests.rs"]
mod tests;
