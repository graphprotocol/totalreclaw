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
//! nonce counter and name a paymaster. [`sign_session_userop`] signs only saves
//! to the data contract that meet these rules.

use alloy_primitives::{Address, U256};
use alloy_sol_types::{sol, SolCall};

use crate::userop::{executeBatchCall, executeCall, hash_userop, UserOperationV7};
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

/// Whether the answer to [`encode_get_session_key`] describes a key that can
/// save to `data_contract` at `now` (Unix seconds): listed for that contract,
/// its end date later than `now`, and not revoked. An answer that is not an
/// entry is an error.
pub fn session_key_is_valid(answer: &[u8], data_contract: &str, now: u64) -> Result<bool> {
    let data_contract = address(data_contract, "data contract")?;
    let entry = decode_session_key(answer)?;
    Ok(!entry.revoked
        && data_contract != Address::ZERO
        && address(&entry.target, "target")? == data_contract
        && entry.valid_until > now)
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

fn not_hex(field: &str) -> Error {
    Error::InvalidInput(format!("{field} is not plain 0x hex"))
}

fn hex_digits<'a>(value: &'a str, field: &str) -> Result<&'a str> {
    value
        .strip_prefix("0x")
        .filter(|digits| digits.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| not_hex(field))
}

fn bytes_field(value: &str, field: &str) -> Result<Vec<u8>> {
    hex::decode(hex_digits(value, field)?).map_err(|_| not_hex(field))
}

fn address_field(value: &str, field: &str) -> Result<Address> {
    hex_digits(value, field)?;
    address(value, field)
}

/// A gas or fee value: at most 128 bits, as the packed operation holds it.
fn amount(value: &str, field: &str) -> Result<String> {
    let digits = hex_digits(value, field)?;
    let amount = u128::from_str_radix(digits, 16).map_err(|_| not_hex(field))?;
    Ok(format!("0x{amount:x}"))
}

/// The operation rebuilt from its parsed fields, so that what is checked is
/// what is hashed. Any field that is not plain hex is an error.
fn parsed(userop: &UserOperationV7) -> Result<UserOperationV7> {
    let address_of = |value: &str, field: &str| address_field(value, field).map(|a| a.to_string());
    let data_of = |value: &str, field: &str| {
        bytes_field(value, field).map(|b| format!("0x{}", hex::encode(b)))
    };
    let nonce = U256::from_str_radix(hex_digits(&userop.nonce, "nonce")?, 16)
        .ok()
        .filter(|_| userop.nonce.len() > 2)
        .ok_or_else(|| not_hex("nonce"))?;
    if userop.factory.is_none() && userop.factory_data.is_some() {
        return Err(Error::InvalidInput("factoryData without a factory".into()));
    }
    let optional = |value: &Option<String>, field: &str, f: &dyn Fn(&str, &str) -> Result<String>| {
        value.as_deref().map(|v| f(v, field)).transpose()
    };
    Ok(UserOperationV7 {
        sender: address_of(&userop.sender, "sender")?,
        nonce: format!("0x{nonce:x}"),
        factory: optional(&userop.factory, "factory", &address_of)?,
        factory_data: optional(&userop.factory_data, "factoryData", &data_of)?,
        call_data: data_of(&userop.call_data, "callData")?,
        call_gas_limit: amount(&userop.call_gas_limit, "callGasLimit")?,
        verification_gas_limit: amount(&userop.verification_gas_limit, "verificationGasLimit")?,
        pre_verification_gas: amount(&userop.pre_verification_gas, "preVerificationGas")?,
        max_fee_per_gas: amount(&userop.max_fee_per_gas, "maxFeePerGas")?,
        max_priority_fee_per_gas: amount(&userop.max_priority_fee_per_gas, "maxPriorityFeePerGas")?,
        paymaster: optional(&userop.paymaster, "paymaster", &address_of)?,
        paymaster_verification_gas_limit: optional(
            &userop.paymaster_verification_gas_limit,
            "paymasterVerificationGasLimit",
            &amount,
        )?,
        paymaster_post_op_gas_limit: optional(
            &userop.paymaster_post_op_gas_limit,
            "paymasterPostOpGasLimit",
            &amount,
        )?,
        paymaster_data: optional(&userop.paymaster_data, "paymasterData", &data_of)?,
        signature: "0x".into(),
    })
}

/// Accept only `execute` / `executeBatch` in canonical form, with at least one
/// call, every target `data_contract` and every value 0.
fn require_saves_only(call_data: &[u8], data_contract: Address) -> Result<()> {
    let single = executeCall::abi_decode_validate(call_data)
        .ok()
        .filter(|call| call.abi_encode() == call_data)
        .map(|call| call.dest == data_contract && call.value == U256::ZERO);
    let batch = || {
        executeBatchCall::abi_decode_validate(call_data)
            .ok()
            .filter(|call| call.abi_encode() == call_data)
            .map(|call| {
                !call.dest.is_empty()
                    && call.values.len() == call.dest.len()
                    && call.data.len() == call.dest.len()
                    && call.dest.iter().all(|dest| *dest == data_contract)
                    && call.values.iter().all(|value| *value == U256::ZERO)
            })
    };
    if single.or_else(batch) == Some(true) {
        Ok(())
    } else {
        Err(Error::InvalidInput(
            "a session key signs only saves to the data contract".into(),
        ))
    }
}

/// Sign a UserOp with a session key: 65 bytes `r, s, v` over the UserOp hash.
///
/// `data_contract` is the contract the caller saves to. Refuses an operation
/// that is not `execute` / `executeBatch` to it with value 0, whose nonce is not
/// on the key's own counter, that names no paymaster, or that has a field which
/// is not plain 0x hex.
pub fn sign_session_userop(
    userop: &UserOperationV7,
    entrypoint: &str,
    chain_id: u64,
    data_contract: &str,
    private_key: &[u8; 32],
) -> Result<Vec<u8>> {
    use k256::ecdsa::SigningKey;

    let signing_key = SigningKey::from_bytes(private_key.into())
        .map_err(|_| Error::Crypto("invalid signing key".into()))?;
    let point = signing_key.verifying_key().to_encoded_point(false);
    let signer = Address::from_raw_public_key(&point.as_bytes()[1..]);

    let userop = parsed(userop)?;
    let entrypoint = address_field(entrypoint, "entry point")?.to_string();
    let data_contract = address_field(data_contract, "data contract")?;

    let sender = address(&userop.sender, "sender")?;
    if data_contract == Address::ZERO || data_contract == sender {
        return Err(Error::InvalidInput("not a data contract".into()));
    }
    require_saves_only(&bytes_field(&userop.call_data, "callData")?, data_contract)?;

    let nonce = U256::from_str_radix(hex_digits(&userop.nonce, "nonce")?, 16)
        .map_err(|_| not_hex("nonce"))?;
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

    let hash = hash_userop(&userop, &entrypoint, chain_id)?;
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
