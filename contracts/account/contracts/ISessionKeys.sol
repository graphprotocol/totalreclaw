// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.24;

/// @notice Session keys of a `TotalReclawAccount`: extra keys that may only call one contract,
///         without value, until an end date, with a paymaster paying the fee. The owner adds and
///         revokes them on the chain.
///
///         A key's operation must use the key's own counter: read the nonce with
///         `EntryPoint.getNonce(account, uint192(uint160(key)))`.
interface ISessionKeys {
    /// @notice One entry of the key list. `validUntil` is the last second (Unix time) at which
    ///         the key works; an entry past that time stays listed until revoked or replaced.
    struct SessionKey {
        address key;
        address target;
        uint48 validUntil;
    }

    /// @notice The owner added `key`, limited to calls to `target` until `validUntil`.
    ///         There is no other way for a key to get access.
    event SessionKeyAdded(address indexed key, address indexed target, uint48 validUntil);

    /// @notice The owner revoked `key`, for ever. Emitted on every call of
    ///         `revokeSessionKey`, also for a key that was not in the list.
    event SessionKeyRevoked(address indexed key);

    /// @notice The key is the zero address or the owner.
    ///         The owner needs no session key.
    error InvalidSessionKey();

    /// @notice The target is the zero address, this account or the EntryPoint.
    ///         A key for the last two would have the owner's power.
    error InvalidSessionTarget();

    /// @notice The end date is not in the future, or more than 365 days ahead.
    ///         A key without an end date is not possible.
    error InvalidEndDate();

    /// @notice The key is in the list already. Its target and end date cannot be changed;
    ///         add a new key instead.
    error SessionKeyExists();

    /// @notice The key was revoked before.
    ///         It can never be added again.
    error SessionKeyWasRevoked();

    /// @notice The list holds `MAX_SESSION_KEYS` keys that have not ended.
    ///         Revoke one first.
    error TooManySessionKeys();

    /// @notice Owner only (the owner key, or the account calling itself). Entries past their end
    ///         date are removed first; with an upgrade, pass this call as `upgradeToAndCall` data.
    function addSessionKey(address key, address target, uint48 validUntil) external;

    /// @notice Owner only. Removes the key if it is listed and blocks it for ever.
    ///         Never reverts for the owner, so it can be repeated safely.
    function revokeSessionKey(address key) external;

    /// @notice All listed keys, at most `MAX_SESSION_KEYS`, in no fixed order.
    ///         Includes ended ones: compare `validUntil` with the current time.
    function getSessionKeys() external view returns (SessionKey[] memory);

    /// @notice The entry for `key` (zeros if not listed) and whether it was revoked.
    ///         For a client that checks its own key.
    function getSessionKey(address key)
        external
        view
        returns (address target, uint48 validUntil, bool revoked);

    /// @notice True while `key` is listed and its end date has not passed.
    ///         Not used during validation, which must not read the block time.
    function isSessionKeyActive(address key) external view returns (bool);

    /// @notice The most keys the list can hold (8).
    ///         Keeps the list readable and the cost of `add` and `revoke` bounded.
    function MAX_SESSION_KEYS() external view returns (uint256);
}
