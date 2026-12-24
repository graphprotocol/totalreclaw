//! The Smart Account address of an owner, computed without a network call.
//!
//! The account is the one `SimpleAccountFactory` (ERC-4337 v0.7) creates for the
//! owner with salt 0: an ERC-1967 proxy deployed with CREATE2. The factory and
//! the implementation are the same on every chain, so the address is too.
//!
//! address = keccak256(0xff, factory, salt, keccak256(init code))[12..]
//! init code = proxy creation code ++ abi.encode(implementation, initialize(owner))
//!
//! Fixture: `tests/parity/fixtures/account-address-v1.json`, whose addresses
//! were read from the factory's `getAddress` on Gnosis.

use tiny_keccak::{Hasher, Keccak};

use crate::{bundle, Error, Result};

/// `SimpleAccountFactory` address (v0.7, same on all EVM chains). Also
/// exported as `userop::SIMPLE_ACCOUNT_FACTORY`.
pub const SIMPLE_ACCOUNT_FACTORY: &str = "0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985";
/// The `SimpleAccount` implementation that factory's proxies point to
/// (its `accountImplementation()`).
const IMPLEMENTATION: &str = "68641de71cfea5a5d0d29712449ee254bb1400c2";
/// `initialize(address)`.
const INITIALIZE: [u8; 4] = [0xc4, 0xd6, 0x6d, 0xe8];

/// The ERC-1967 proxy creation code inside the factory (1047 bytes, keccak256
/// `0xfc0448e00d75d29e6e7a453d8bc553c6f5a89cc048d8b45606eadf8158c5febc`).
const PROXY_CREATION_CODE: &str = concat!(
    "608060405260405161041738038061041783398101604081905261002291610268565b61002c8282610033565b505061",
    "0352565b61003c82610092565b6040516001600160a01b038316907fbc7cd75a20ee27fd9adebab32041f755214dbc6b",
    "ffa90cc0225b39da2e5c2d3b90600090a280511561008657610081828261010e565b505050565b61008e610185565b50",
    "50565b806001600160a01b03163b6000036100cd57604051634c9c8ce360e01b81526001600160a01b03821660048201",
    "526024015b60405180910390fd5b7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc80",
    "546001600160a01b0319166001600160a01b0392909216919091179055565b6060600080846001600160a01b03168460",
    "405161012b9190610336565b600060405180830381855af49150503d8060008114610166576040519150601f19603f3d",
    "011682016040523d82523d6000602084013e61016b565b606091505b50909250905061017c8583836101a6565b959450",
    "50505050565b34156101a45760405163b398979f60e01b815260040160405180910390fd5b565b6060826101bb576101",
    "b682610205565b6101fe565b81511580156101d257506001600160a01b0384163b155b156101fb57604051639996b315",
    "60e01b81526001600160a01b03851660048201526024016100c4565b50805b9392505050565b80511561021557805180",
    "82602001fd5b604051630a12f52160e11b815260040160405180910390fd5b634e487b7160e01b600052604160045260",
    "246000fd5b60005b8381101561025f578181015183820152602001610247565b50506000910152565b60008060408385",
    "03121561027b57600080fd5b82516001600160a01b038116811461029257600080fd5b60208401519092506001600160",
    "401b03808211156102af57600080fd5b818501915085601f8301126102c357600080fd5b8151818111156102d5576102",
    "d561022e565b604051601f8201601f19908116603f011681019083821181831017156102fd576102fd61022e565b8160",
    "405282815288602084870101111561031657600080fd5b610327836020830160208801610244565b8095505050505050",
    "9250929050565b60008251610348818460208701610244565b9190910192915050565b60b7806103606000396000f3fe",
    "6080604052600a600c565b005b60186014601a565b605e565b565b600060597f360894a13ba1a3210667c828492db98d",
    "ca3e2076cc3735a920a3ca505d382bbc5473ffffffffffffffffffffffffffffffffffffffff1690565b905090565b36",
    "60008037600080366000845af43d6000803e808015607c573d6000f35b3d6000fdfea2646970667358221220d7f23a80",
    "daebb5531c9e4a18d87e812fca112e5df7e56433218edcc12bbe415d64736f6c63430008170033",
);

fn keccak256(parts: &[&[u8]]) -> [u8; 32] {
    let mut keccak = Keccak::v256();
    for part in parts {
        keccak.update(part);
    }
    let mut hash = [0u8; 32];
    keccak.finalize(&mut hash);
    hash
}

fn fixed(hex_text: &str) -> Result<Vec<u8>> {
    hex::decode(hex_text).map_err(|_| Error::Crypto("invalid account constant".into()))
}

/// An address as a left-padded 32-byte ABI word.
fn word(address: &[u8]) -> [u8; 32] {
    let mut word = [0u8; 32];
    word[32 - address.len()..].copy_from_slice(address);
    word
}

/// The Smart Account address (0x-prefixed, lowercase) of `owner`, a 0x-prefixed
/// address. All-lowercase and all-uppercase input is accepted; mixed case must
/// be the EIP-55 checksum. The zero address is refused. Compare addresses
/// without case: other sources return the checksummed form.
pub fn smart_account_address(owner: &str) -> Result<String> {
    let refused = || Error::InvalidInput("owner is not an address".into());
    let digits = owner.strip_prefix("0x").ok_or_else(refused)?;
    let mixed = digits.bytes().any(|b| b.is_ascii_lowercase())
        && digits.bytes().any(|b| b.is_ascii_uppercase());
    // A typo in a checksummed address is another account's address.
    if mixed && !bundle::to_eip55_checksum(owner, "owner").is_ok_and(|c| c == owner) {
        return Err(refused());
    }
    let owner = hex::decode(digits).map_err(|_| refused())?;
    if owner.len() != 20 || owner.iter().all(|&b| b == 0) {
        return Err(refused());
    }

    // abi.encode(address implementation, bytes initialize(owner))
    let mut data = [0u8; 64];
    data[..4].copy_from_slice(&INITIALIZE);
    data[4..36].copy_from_slice(&word(&owner));
    let arguments = [
        word(&fixed(IMPLEMENTATION)?),
        word(&[0x40]), // offset of the bytes
        word(&[36]),   // their length
    ]
    .concat();

    let init_code_hash = keccak256(&[&fixed(PROXY_CREATION_CODE)?, &arguments, &data]);
    let salt = [0u8; 32];
    let factory = fixed(&SIMPLE_ACCOUNT_FACTORY[2..])?;
    let hash = keccak256(&[&[0xff], &factory, &salt, &init_code_hash]);
    Ok(format!("0x{}", hex::encode(&hash[12..])))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The constants are the ones the fixture names.
    #[test]
    fn constants_match_the_fixture() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../tests/parity/fixtures/account-address-v1.json"
        ))
        .unwrap();
        let text = |field: &str| fixture[field].as_str().unwrap().to_lowercase();
        assert_eq!(text("factory"), SIMPLE_ACCOUNT_FACTORY.to_lowercase());
        assert_eq!(text("implementation"), format!("0x{IMPLEMENTATION}"));
        assert_eq!(fixture["salt"], 0); // the code uses 32 zero bytes
        let code = hex::decode(PROXY_CREATION_CODE).unwrap();
        assert_eq!(
            text("creation_code_keccak"),
            format!("0x{}", hex::encode(keccak256(&[&code])))
        );
    }
}
