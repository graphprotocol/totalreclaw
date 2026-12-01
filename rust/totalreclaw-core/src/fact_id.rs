//! Fact ids on DataEdge V1 and V2.
//!
//! The V1 subgraph keys a fact by the payload id (protobuf field 1). The V2
//! subgraph keys it by `<sender>:<payload id>`, where `sender` is the Smart
//! Account as lowercase hex (`compositeId` in `subgraph/src/mapping.ts`, which
//! is the authority on the format). The relay switches per environment and
//! clients cache billing, so a client must work on both at the same time.
//!
//! - **Write and store** with [`to_payload_id`]: payload and tombstone ids,
//!   `superseded_by`, caches, decision logs, checkpoints. The bare id works on
//!   V1 and V2, the composite one only on V2.
//! - **Read by id** with [`lookup_ids`], in an owner-scoped `id_in` query.
//! - `owner` must be the sender of the UserOp (the Smart Account), never the
//!   EOA that signs it: the V2 mapping keys by the caller. Where a client has
//!   both, pass what it sends from (`sender or owner` in Python `forget_fact`).
//!
//! For every id that [`to_subgraph_id`] accepts, writing
//! `to_payload_id(owner, id)` on V2 lands on `to_subgraph_id(owner, id)`.

use crate::{Error, Result};

const ADDRESS_LEN: usize = 42;

fn is_address(bytes: &[u8]) -> bool {
    bytes.len() == ADDRESS_LEN
        && bytes[0] == b'0'
        && matches!(bytes[1], b'x' | b'X')
        && bytes[2..].iter().all(u8::is_ascii_hexdigit)
}

fn normalize_owner(owner: &str) -> Result<String> {
    if !is_address(owner.as_bytes()) {
        return Err(Error::InvalidInput("owner is not an address (0x + 40 hex digits)".into()));
    }
    Ok(owner.to_ascii_lowercase())
}

/// Split `<address>:<rest>`; `None` when `id` has no address prefix.
fn split_prefix(id: &str) -> Option<(&str, &str)> {
    let bytes = id.as_bytes();
    if bytes.get(ADDRESS_LEN) != Some(&b':') || !is_address(&bytes[..ADDRESS_LEN]) {
        return None;
    }
    // The first 43 bytes are ASCII, so both cuts are on character boundaries.
    Some((&id[..ADDRESS_LEN], &id[ADDRESS_LEN + 1..]))
}

fn empty_id() -> Error {
    Error::InvalidInput("fact id is empty".into())
}

/// The V2 subgraph id of a fact of `owner`, from either form of its id.
///
/// Idempotent. The owner address, also as a prefix of `id`, is accepted in any
/// case and lowercased; the rest of the id is kept byte for byte.
///
/// Errors (`InvalidInput`): `owner` is not an address; the id is empty or has
/// nothing after the prefix; the id carries the prefix of another account
/// (neither that account's fact nor one of ours).
pub fn to_subgraph_id(owner: &str, id: &str) -> Result<String> {
    let owner = normalize_owner(owner)?;
    let payload = match split_prefix(id) {
        None => id,
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case(&owner) => rest,
        Some(_) => return Err(Error::InvalidInput("fact id belongs to another account".into())),
    };
    if payload.is_empty() {
        return Err(empty_id());
    }
    Ok(format!("{owner}:{payload}"))
}

/// The payload id of a fact of `owner`: `id` without the owner's own prefix.
///
/// Total over ids a subgraph can return, so one odd row cannot fail a recall:
/// a foreign prefix is returned unchanged, and an own prefix with nothing
/// after it is kept (its address lowercased). Validate an id that comes from a user or a model with
/// [`lookup_ids`] before writing it.
///
/// If another address prefix follows the own one, the own one stays: without
/// it, the mapping (or [`to_subgraph_id`]) would resolve the id differently.
///
/// Errors (`InvalidInput`): `owner` is not an address; the id is empty.
pub fn to_payload_id(owner: &str, id: &str) -> Result<String> {
    let owner = normalize_owner(owner)?;
    if id.is_empty() {
        return Err(empty_id());
    }
    Ok(match split_prefix(id) {
        Some((prefix, rest)) if prefix.eq_ignore_ascii_case(&owner) => {
            if rest.is_empty() || split_prefix(rest).is_some() {
                format!("{owner}:{rest}")
            } else {
                rest.to_string()
            }
        }
        _ => id.to_string(),
    })
}

/// The ids to request for one fact, so that one `id_in` query finds it on V1
/// and on V2: the payload id, then the V2 subgraph id (one id if equal).
///
/// The order is the precedence when both rows come back. That happens only on
/// V1, when a client wrote a composite id there; the payload id row is the
/// fact. Pick the row with [`crate::confirm::select_fact_row`].
///
/// Scope the query by owner. On V1 both owner and id are chosen by the writer,
/// so the owner filter selects but does not authenticate; the payload id
/// precedence limits the effect. On V2 the owner is the on-chain caller.
///
/// Errors as [`to_subgraph_id`].
pub fn lookup_ids(owner: &str, id: &str) -> Result<Vec<String>> {
    let subgraph_id = to_subgraph_id(owner, id)?;
    let payload_id = to_payload_id(owner, id)?;
    if payload_id == subgraph_id {
        return Ok(vec![subgraph_id]);
    }
    Ok(vec![payload_id, subgraph_id])
}
