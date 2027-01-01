// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.24;

import {SimpleAccount} from "account-abstraction/contracts/samples/SimpleAccount.sol";
import {IEntryPoint} from "account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {
    PackedUserOperation
} from "account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {
    SIG_VALIDATION_FAILED,
    SIG_VALIDATION_SUCCESS,
    _packValidationData
} from "account-abstraction/contracts/core/Helpers.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {ISessionKeys} from "./ISessionKeys.sol";

/**
 * @title TotalReclawAccount
 * @notice A `SimpleAccount` (eth-infinitism v0.7.0) that also accepts session keys. Accounts reach
 *         it by upgrading their proxy, so their address does not change.
 *
 *         The owner signs as before. A session key is added by the owner on the chain and may only
 *         call `execute` / `executeBatch` to its one target, without value, until its end date,
 *         and only in an operation that a paymaster pays for, on the key's own nonce counter
 *         (`nonce key = uint192(uint160(key))`).
 *         The list is public (`getSessionKeys`) and a revoked key can never return.
 *
 *         LIMITS: this restricts who may WRITE. It does not protect what a host can read: the vault
 *         keys decrypt every memory, with or without a session key. How often a key writes, and
 *         what it writes, is not limited here.
 *
 *         A key is tied to its target's address. A new storage contract needs new keys.
 *
 *         ANY paymaster counts as "a paymaster pays". An account that has approved a token
 *         paymaster to take its tokens lets a session key spend them on fees: do not give such
 *         an account a session key. A key can also fill a bundler's queue for this account with
 *         its own waiting operations; the owner can then revoke through another bundler, or with
 *         a direct transaction to `revokeSessionKey`.
 *
 *         GPL-3.0 because it inherits `SimpleAccount` (GPL-3.0).
 */
contract TotalReclawAccount is SimpleAccount, ISessionKeys {
    /// @dev The canonical v0.7 EntryPoint, fixed so the creation code has no constructor
    ///      arguments.
    address internal constant ENTRY_POINT_V07 = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;

    /// @dev The furthest end date `addSessionKey` accepts.
    uint256 internal constant MAX_SESSION_LIFETIME = 365 days;

    /// @inheritdoc ISessionKeys
    uint256 public constant MAX_SESSION_KEYS = 8;

    /// @dev One storage slot. `validUntil == 0` means not listed.
    struct Entry {
        address target;
        uint48 validUntil;
    }

    /// @custom:storage-location erc7201:totalreclaw.account.sessionkeys
    struct SessionKeyStorage {
        mapping(address key => Entry) entries;
        mapping(address key => bool) revoked;
        address[] list;
    }

    // keccak256(abi.encode(uint256(keccak256("totalreclaw.account.sessionkeys")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant SESSION_KEY_STORAGE_LOCATION =
        0x93ec0d14d62ae42f5c43c594ab5fc270681dab686d50adb6a516393064aef500;

    /// @dev `SimpleAccount`'s constructor disables the initializers of this implementation. An
    ///      upgraded proxy keeps its own initialized state, so it cannot be initialized again.
    constructor() SimpleAccount(IEntryPoint(ENTRY_POINT_V07)) {}

    // -------------------------------------------------------------------
    // Owner: add and revoke.
    // -------------------------------------------------------------------

    /// @inheritdoc ISessionKeys
    function addSessionKey(address key, address target, uint48 validUntil) external onlyOwner {
        if (key == address(0) || key == owner) revert InvalidSessionKey();
        // The call runs AS this account: a key for the account or the EntryPoint would have the
        // owner's power (upgrade, withdraw the deposit).
        if (target == address(0) || target == address(this) || target == address(entryPoint())) {
            revert InvalidSessionTarget();
        }
        if (validUntil <= block.timestamp || validUntil > block.timestamp + MAX_SESSION_LIFETIME) {
            revert InvalidEndDate();
        }

        SessionKeyStorage storage $ = _sessionKeyStorage();
        if ($.revoked[key]) revert SessionKeyWasRevoked();
        _removeEnded($);
        if ($.entries[key].validUntil != 0) revert SessionKeyExists();
        if ($.list.length >= MAX_SESSION_KEYS) revert TooManySessionKeys();

        $.entries[key] = Entry(target, validUntil);
        $.list.push(key);
        emit SessionKeyAdded(key, target, validUntil);
    }

    /// @inheritdoc ISessionKeys
    function revokeSessionKey(address key) external onlyOwner {
        SessionKeyStorage storage $ = _sessionKeyStorage();
        $.revoked[key] = true;
        uint256 length = $.list.length;
        for (uint256 i = 0; i < length; i++) {
            if ($.list[i] == key) {
                _removeAt($, i);
                break;
            }
        }
        emit SessionKeyRevoked(key);
    }

    // -------------------------------------------------------------------
    // Views.
    // -------------------------------------------------------------------

    /// @inheritdoc ISessionKeys
    function getSessionKeys() external view returns (SessionKey[] memory keys) {
        SessionKeyStorage storage $ = _sessionKeyStorage();
        keys = new SessionKey[]($.list.length);
        for (uint256 i = 0; i < keys.length; i++) {
            address key = $.list[i];
            Entry memory entry = $.entries[key];
            keys[i] = SessionKey(key, entry.target, entry.validUntil);
        }
    }

    /// @inheritdoc ISessionKeys
    function getSessionKey(address key)
        external
        view
        returns (address target, uint48 validUntil, bool revoked)
    {
        SessionKeyStorage storage $ = _sessionKeyStorage();
        Entry memory entry = $.entries[key];
        return (entry.target, entry.validUntil, $.revoked[key]);
    }

    /// @inheritdoc ISessionKeys
    function isSessionKeyActive(address key) external view returns (bool) {
        uint48 validUntil = _sessionKeyStorage().entries[key].validUntil;
        return validUntil != 0 && block.timestamp <= validUntil;
    }

    // -------------------------------------------------------------------
    // Validation.
    // -------------------------------------------------------------------

    /// @inheritdoc SimpleAccount
    /// @dev The owner is checked first and accepted exactly as by `SimpleAccount` (EIP-191 hash).
    ///      `tryRecover` instead of `recover`: a signature that is not the owner's must not
    ///      revert before the session-key check.
    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        view
        override
        returns (uint256 validationData)
    {
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(
            MessageHashUtils.toEthSignedMessageHash(userOpHash), userOp.signature
        );
        if (err == ECDSA.RecoverError.NoError && signer == owner) {
            return SIG_VALIDATION_SUCCESS;
        }
        return _validateSessionKey(userOp, userOpHash);
    }

    /// @dev A session key signs the raw userOpHash (65 bytes, no EIP-191 prefix). The end date is
    ///      returned to the EntryPoint, which enforces it: validation may not read the block time.
    ///
    ///      The calls and the paymaster are checked BEFORE the signer is looked up, on purpose. Bundlers estimate
    ///      gas with a dummy signature of an unknown signer; it must cost as much as a real one.
    function _validateSessionKey(PackedUserOperation calldata userOp, bytes32 userOpHash)
        private
        view
        returns (uint256)
    {
        if (userOp.signature.length != 65) return SIG_VALIDATION_FAILED;

        address target = _onlyTarget(userOp.callData);
        // Sponsored gas only. The EntryPoint reads a zero address as "no paymaster".
        bool sponsored = userOp.paymasterAndData.length >= 20
            && bytes20(userOp.paymasterAndData[:20]) != bytes20(0);
        (address signer, ECDSA.RecoverError err,) =
            ECDSA.tryRecover(userOpHash, userOp.signature);
        Entry memory entry = _sessionKeyStorage().entries[signer];

        if (
            err != ECDSA.RecoverError.NoError || entry.validUntil == 0 || target == address(0)
                || entry.target != target || !sponsored || userOp.nonce >> 64 != uint160(signer)
        ) {
            return SIG_VALIDATION_FAILED;
        }
        return _packValidationData(false, entry.validUntil, 0);
    }

    /// @dev The one address that every call in `callData` goes to, without value. Zero if
    ///      `callData` is not `execute` / `executeBatch`, sends value, calls different addresses,
    ///      or is an empty or uneven batch. The call data of the inner calls is not restricted:
    ///      the storage contract takes raw payloads without a function selector.
    function _onlyTarget(bytes calldata callData) private view returns (address) {
        if (callData.length < 4) return address(0);
        bytes4 selector = bytes4(callData[:4]);

        if (selector == SimpleAccount.execute.selector) {
            if (callData.length < 4 + 32 * 3) return address(0);
            (address dest, uint256 value,) = abi.decode(callData[4:], (address, uint256, bytes));
            return value == 0 ? dest : address(0);
        }

        if (selector == SimpleAccount.executeBatch.selector) {
            try this._decodeExecuteBatch(callData[4:]) returns (
                address[] memory targets, uint256[] memory values, uint256 datasLength
            ) {
                uint256 n = targets.length;
                if (n == 0 || values.length != n || datasLength != n) return address(0);
                for (uint256 i = 0; i < n; i++) {
                    if (targets[i] != targets[0] || values[i] != 0) return address(0);
                }
                return targets[0];
            } catch {
                return address(0);
            }
        }

        return address(0);
    }

    /// @dev External only so that a malformed batch can be caught. The whole payload is decoded,
    ///      but only `datas.length` is returned: copying the payloads back would cost gas.
    function _decodeExecuteBatch(bytes calldata payload)
        external
        pure
        returns (address[] memory targets, uint256[] memory values, uint256 datasLength)
    {
        bytes[] memory datas;
        (targets, values, datas) = abi.decode(payload, (address[], uint256[], bytes[]));
        datasLength = datas.length;
    }

    // -------------------------------------------------------------------
    // Storage.
    // -------------------------------------------------------------------

    /// @dev All session-key state is at an ERC-7201 slot of this account, so it cannot collide
    ///      with `owner` (slot 0), and validation may read it (ERC-7562 STO-010).
    function _sessionKeyStorage() private pure returns (SessionKeyStorage storage $) {
        // solhint-disable-next-line no-inline-assembly
        assembly {
            $.slot := SESSION_KEY_STORAGE_LOCATION
        }
    }

    function _removeEnded(SessionKeyStorage storage $) private {
        uint256 i = $.list.length;
        while (i > 0) {
            i--;
            if ($.entries[$.list[i]].validUntil < block.timestamp) _removeAt($, i);
        }
    }

    function _removeAt(SessionKeyStorage storage $, uint256 index) private {
        delete $.entries[$.list[index]];
        $.list[index] = $.list[$.list.length - 1];
        $.list.pop();
    }
}
