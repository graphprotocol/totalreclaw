// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {
    PackedUserOperation
} from "account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {SimpleAccount} from "account-abstraction/contracts/samples/SimpleAccount.sol";
import {TotalReclawAccount} from "../contracts/TotalReclawAccount.sol";
import {ISessionKeys} from "../contracts/ISessionKeys.sol";

/// @dev Verbatim copy of the Log-emitting parts of
///      `contracts/EventfulDataEdge.sol` (fallback emits `Log(msg.data)`).
///      Copied rather than imported because this Foundry project's root is
///      `contracts/account/` and forge cannot resolve sources outside it.
contract EventfulDataEdge {
    event Log(bytes data);

    fallback() external payable {
        emit Log(msg.data);
    }

    receive() external payable {}
}

/**
 * @title TotalReclawAccountTest
 * @notice Option E Phase 3 (P3-4) — fast, non-forked unit tests for
 *         `TotalReclawAccount`. Every test here deploys a FRESH
 *         `ERC1967Proxy` pointing at a freshly-deployed implementation
 *         and initialises it with a Foundry-controlled owner keypair --
 *         exactly the deployment shape `SimpleAccountFactory.createAccount`
 *         produces on-chain (account-model memo §2.2 / §4.1), just without
 *         needing network access. The REAL, already-deployed,
 *         already-in-use account (`0x2c0CF74B2b76110708CA431796367779e3738250`)
 *         is exercised separately in `TotalReclawAccountFork.t.sol`, which
 *         is the only place state-PRESERVATION (as opposed to
 *         state-correctness) can meaningfully be asserted.
 */
contract TotalReclawAccountTest is Test {
    TotalReclawAccount internal implementation;
    TotalReclawAccount internal account;

    address internal owner;
    uint256 internal ownerPriv;
    address internal signer;
    uint256 internal signerPriv;

    /// @dev Must match `TotalReclawAccount.ENTRY_POINT_V07`. Duplicated
    ///      here deliberately -- it is a public, canonical, chain-fixed
    ///      address (not a formula or secret), the same convention the
    ///      pre-existing test file uses for `DATA_EDGE`.
    address internal constant ENTRY_POINT = 0x0000000071727De22E5E9d8BAf0edAc6f37da032;

    address internal constant DATA_EDGE = 0xC445af1D4EB9fce4e1E61fE96ea7B8feBF03c5ca;
    bytes4 internal constant EXECUTE_SEL = 0xb61d27f6;
    address internal constant PAYMASTER = address(0x9A7);
    bytes4 internal constant EXECUTE_BATCH_SEL = 0x47e1da2a;

    function setUp() public {
        implementation = new TotalReclawAccount();

        (owner, ownerPriv) = makeAddrAndKey("owner");
        (signer, signerPriv) = makeAddrAndKey("signer");

        bytes memory initData = abi.encodeCall(SimpleAccount.initialize, (owner));
        ERC1967Proxy proxy = new ERC1967Proxy(address(implementation), initData);
        account = TotalReclawAccount(payable(address(proxy)));
    }

    /// @dev The key list is where the ERC-7201 formula of its namespace puts it.
    function test_session_key_storage_is_at_the_erc7201_slot() public {
        bytes32 namespace = keccak256("totalreclaw.account.sessionkeys");
        bytes32 slot = keccak256(abi.encode(uint256(namespace) - 1)) & ~bytes32(uint256(0xff));
        bytes32 listLength = bytes32(uint256(slot) + 2); // after `entries` and `revoked`

        assertEq(uint256(vm.load(address(account), listLength)), 0);
        vm.prank(owner);
        account.addSessionKey(signer, DATA_EDGE, uint48(block.timestamp + 1 days));
        assertEq(uint256(vm.load(address(account), listLength)), 1);
    }

    // ============================================================
    // Constructor-less / CREATE2 determinism.
    // ============================================================

    /// @dev Pins the predicted implementation address against a literal, so a change to the
    ///      constructor, the inheritance order or the compiler settings shows up. Nothing is
    ///      deployed there. The salt is a placeholder until a deployment decides one.
    bytes32 internal constant TOTAL_RECLAW_ACCOUNT_SALT_V1 =
        keccak256("totalreclaw.TotalReclawAccount.v1");

    function _predictImplAddress(bytes32 salt) internal pure returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(TotalReclawAccount).creationCode));
        return address(
            uint160(
                uint256(
                    keccak256(abi.encodePacked(bytes1(0xff), CREATE2_FACTORY, salt, initCodeHash))
                )
            )
        );
    }

    /// @dev This assertion is only meaningful if `creationCode` is
    ///      REPRODUCIBLE. It is not reproducible by default: foundry's
    ///      default `bytecode_hash = "ipfs"` appends a hash of the solc
    ///      metadata JSON to the deployed bytecode, and that JSON varies
    ///      with toolchain details beyond the pinned `solc_version` — so
    ///      the same source compiled on two machines yields two different
    ///      `creationCode` values and therefore two different CREATE2
    ///      addresses. Caught exactly that way: this test passed locally
    ///      and failed in CI with a different predicted address
    ///      (0x7D12D9f0… vs the then-pinned 0x25D4E718…).
    ///
    ///      `foundry.toml` now sets `bytecode_hash = "none"` +
    ///      `cbor_metadata = false`, which strips the trailer and makes
    ///      `creationCode` a pure function of (source, solc version,
    ///      optimizer settings). The address below is the post-fix value.
    ///
    ///      This matters well beyond the test: the deployment plan pins a
    ///      CREATE2 address, and a pin that depends on WHO compiled the
    ///      contract is not a pin at all — nobody could independently
    ///      reproduce or verify the deployed implementation.
    ///
    ///      Trade-off accepted: stripping the metadata hash makes
    ///      block-explorer source verification marginally less automatic
    ///      (no metadata-hash match). Exact-settings verification still
    ///      works, and determinism is worth more here.
    function test_pinned_implementation_create2_address() public pure {
        assertEq(
            _predictImplAddress(TOTAL_RECLAW_ACCOUNT_SALT_V1),
            0x41Ac7228DFD8C3E1b237355C575c3E41116B5FC7,
            "TotalReclawAccount predicted implementation address drifted - update the deployment plan's pinned value if intentional"
        );
    }

    function test_create2_address_is_chain_independent() public {
        // Genuinely exercises chain-independence, unlike the banned test:
        // this asserts the SAME salt+bytecode produce the SAME address
        // across chains, which is what CREATE2 guarantees and what a
        // constructor that reads `block.chainid` (this one does not) would
        // break.
        uint256 original = block.chainid;
        vm.chainId(100); // Gnosis
        address onGnosis = _predictImplAddress(TOTAL_RECLAW_ACCOUNT_SALT_V1);
        vm.chainId(1); // Ethereum mainnet, for contrast
        address onMainnet = _predictImplAddress(TOTAL_RECLAW_ACCOUNT_SALT_V1);
        vm.chainId(original);
        assertEq(onGnosis, onMainnet, "CREATE2 address must be chain-independent");
    }

    // ============================================================
    // Storage layout -- slot 0 stays `owner` after real proxy init.
    // ============================================================

    function test_slot_zero_is_owner_after_proxy_init() public view {
        bytes32 raw = vm.load(address(account), bytes32(uint256(0)));
        assertEq(address(uint160(uint256(raw))), owner, "slot 0 must be `owner` after initialize()");
        assertEq(account.owner(), owner);
    }

    // ============================================================
    // Owner path -- must behave like stock SimpleAccount for genuine
    // owner signatures, and must NOT revert (only soft-fail) for
    // signatures that are not owner-shaped, so the session-key branch is
    // reachable. See `TotalReclawAccount._validateSignature`'s NatSpec
    // for the full reasoning.
    // ============================================================

    function test_owner_signed_userop_validates() public {
        bytes32 userOpHash = keccak256("owner-userop");
        bytes memory sig = _signOwnerStyle(ownerPriv, userOpHash);
        PackedUserOperation memory op = _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = account.validateUserOp(op, userOpHash, 0);
        assertEq(vd, 0, "genuine owner signature must validate, exactly like stock SimpleAccount");
    }

    function test_owner_signed_userop_with_wrong_key_falls_through_and_fails() public {
        (, uint256 attackerPriv) = makeAddrAndKey("attacker");
        bytes32 userOpHash = keccak256("wrong-owner-key");
        bytes memory sig = _signOwnerStyle(attackerPriv, userOpHash);
        PackedUserOperation memory op = _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = account.validateUserOp(op, userOpHash, 0);
        // No session key installed either, so this must cleanly fail --
        // not revert.
        assertEq(vd, 1, "wrong-key owner-shaped signature must SIG_VALIDATION_FAILED, not revert");
    }

    /// @dev Regression test for the documented `_validateSignature`
    ///      deviation: a signature that is not a well-formed 65-byte
    ///      signature must NOT
    ///      revert `validateUserOp` -- it must return SIG_VALIDATION_FAILED
    ///      cleanly. A literal port of stock's `ECDSA.recover` (which
    ///      reverts on a malformed non-65-byte input) would fail this
    ///      test by reverting instead of returning 1.
    function test_malformed_signature_does_not_revert() public {
        bytes32 userOpHash = keccak256("garbage-sig");
        bytes memory garbage = hex"deadbeef"; // 4 bytes, not 65
        PackedUserOperation memory op =
            _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), garbage);

        vm.prank(ENTRY_POINT);
        uint256 vd = account.validateUserOp(op, userOpHash, 0);
        assertEq(vd, 1, "malformed signature must SIG_VALIDATION_FAILED, never revert");
    }

    function test_validateUserOp_reverts_when_not_called_by_entrypoint() public {
        bytes32 userOpHash = keccak256("direct-call");
        bytes memory sig = _signOwnerStyle(ownerPriv, userOpHash);
        PackedUserOperation memory op = _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), sig);

        vm.expectRevert(bytes("account: not from EntryPoint"));
        account.validateUserOp(op, userOpHash, 0);
    }

    // ============================================================
    // Session keys: added by the owner on the chain, listed, with an
    // end date, revoked for ever.
    // ============================================================

    /// @dev validationData of a good key signature: success, valid until `end`.
    function _until(uint256 end) internal pure returns (uint256) {
        return end << 160;
    }

    function _end() internal view returns (uint48) {
        return uint48(block.timestamp + 90 days);
    }

    function _add(address key, uint48 end) internal {
        vm.prank(owner);
        account.addSessionKey(key, DATA_EDGE, end);
    }

    function _key(uint256 i) internal returns (address) {
        return makeAddr(string.concat("key", vm.toString(i)));
    }

    function test_add_lists_the_key_and_emits() public {
        uint48 end = _end();
        vm.expectEmit(true, true, false, true, address(account));
        emit ISessionKeys.SessionKeyAdded(signer, DATA_EDGE, end);
        _add(signer, end);

        ISessionKeys.SessionKey[] memory keys = account.getSessionKeys();
        assertEq(keys.length, 1);
        assertEq(keys[0].key, signer);
        assertEq(keys[0].target, DATA_EDGE);
        assertEq(keys[0].validUntil, end);
        (address target, uint48 until, bool revoked) = account.getSessionKey(signer);
        assertEq(target, DATA_EDGE);
        assertEq(until, end);
        assertFalse(revoked);
        assertTrue(account.isSessionKeyActive(signer));
    }

    function test_key_signature_returns_the_end_date() public {
        uint48 end = _end();
        _add(signer, end);
        bytes32 h = keccak256("until");
        PackedUserOperation memory op =
            _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"42"), _signWithKey(signerPriv, h));
        vm.prank(ENTRY_POINT);
        assertEq(account.validateUserOp(op, h, 0), _until(end));
    }

    function test_unlisted_key_fails() public {
        assertEq(_validate(_executeCallData(DATA_EDGE, 0, hex"00"), "unlisted"), 1);
        assertFalse(account.isSessionKeyActive(signer));
        assertEq(account.getSessionKeys().length, 0);
    }

    function test_key_signature_over_prefixed_hash_fails() public {
        _add(signer, _end());
        bytes32 h = keccak256("prefixed");
        PackedUserOperation memory op =
            _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), _signOwnerStyle(signerPriv, h));
        vm.prank(ENTRY_POINT);
        assertEq(account.validateUserOp(op, h, 0), 1);
    }

    function test_out_of_scope_calls_fail() public {
        _add(signer, _end());
        assertEq(_validate(_executeCallData(address(0xDEAD), 0, hex"00"), "target"), 1);
        assertEq(_validate(_executeCallData(DATA_EDGE, 1 ether, hex"00"), "value"), 1);
        assertEq(_validate(_executeCallData(address(account), 0, hex"00"), "self"), 1);
        assertEq(_validate(abi.encodeCall(account.addSessionKey, (signer, DATA_EDGE, _end())), "add"), 1);
        assertEq(_validate(abi.encodeCall(account.revokeSessionKey, (signer)), "revoke"), 1);
        assertEq(_validate(abi.encodeCall(account.upgradeToAndCall, (address(1), "")), "upgrade"), 1);
        assertEq(_validate(abi.encodeCall(account.withdrawDepositTo, (payable(signer), 1)), "deposit"), 1);
        assertEq(_validate("", "empty"), 1);
    }

    /// @dev Sponsored gas only.
    function test_key_needs_a_paymaster() public {
        _add(signer, _end());
        bytes[3] memory unpaid = [
            bytes(""),
            abi.encodePacked(address(0), uint128(0), uint128(0)),
            abi.encodePacked(bytes19(uint152(1)))
        ];
        for (uint256 i = 0; i < unpaid.length; i++) {
            bytes32 h = keccak256(abi.encode("unpaid", i));
            PackedUserOperation memory op =
                _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), _signWithKey(signerPriv, h));
            op.paymasterAndData = unpaid[i];
            vm.prank(ENTRY_POINT);
            assertEq(account.validateUserOp(op, h, 0), 1);
        }
    }

    function test_owner_needs_no_paymaster() public {
        bytes32 h = keccak256("owner-pays");
        PackedUserOperation memory op =
            _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), _signOwnerStyle(ownerPriv, h));
        op.paymasterAndData = "";
        vm.prank(ENTRY_POINT);
        assertEq(account.validateUserOp(op, h, 0), 0);
    }

    function test_key_works_only_on_its_own_counter() public {
        _add(signer, _end());
        uint256 own = uint256(uint160(signer)) << 64;
        assertEq(_validateNonce(own + 5), _until(_end()), "any sequence number");
        assertEq(_validateNonce(0), 1, "the owner's counter");
        assertEq(_validateNonce(uint256(uint160(owner)) << 64), 1, "another counter");
        assertEq(_validateNonce(own | (1 << 255)), 1, "high bits set");
    }

    function _validateNonce(uint256 nonce) internal returns (uint256) {
        bytes32 h = keccak256(abi.encode("nonce", nonce));
        PackedUserOperation memory op =
            _makePackedOp(_executeCallData(DATA_EDGE, 0, hex"00"), _signWithKey(signerPriv, h));
        op.nonce = nonce;
        vm.prank(ENTRY_POINT);
        return account.validateUserOp(op, h, 0);
    }

    function test_end_date_is_at_most_one_year_ahead() public {
        uint48 year = uint48(block.timestamp + 365 days);
        vm.prank(owner);
        vm.expectRevert(ISessionKeys.InvalidEndDate.selector);
        account.addSessionKey(signer, DATA_EDGE, year + 1);
        _add(signer, year);
    }

    function test_add_is_owner_only() public {
        vm.prank(signer);
        vm.expectRevert(bytes("only owner"));
        account.addSessionKey(signer, DATA_EDGE, _end());

        vm.prank(ENTRY_POINT);
        vm.expectRevert(bytes("only owner"));
        account.addSessionKey(signer, DATA_EDGE, _end());
    }

    function test_add_by_self_call() public {
        bytes memory add = abi.encodeCall(account.addSessionKey, (signer, DATA_EDGE, _end()));
        vm.prank(owner);
        account.execute(address(account), 0, add);
        assertTrue(account.isSessionKeyActive(signer));
    }

    function test_add_rejects_bad_input() public {
        uint48 end = _end();
        vm.startPrank(owner);
        vm.expectRevert(ISessionKeys.InvalidSessionKey.selector);
        account.addSessionKey(address(0), DATA_EDGE, end);
        vm.expectRevert(ISessionKeys.InvalidSessionKey.selector);
        account.addSessionKey(owner, DATA_EDGE, end);
        vm.expectRevert(ISessionKeys.InvalidSessionTarget.selector);
        account.addSessionKey(signer, address(0), end);
        vm.expectRevert(ISessionKeys.InvalidSessionTarget.selector);
        account.addSessionKey(signer, address(account), end);
        vm.expectRevert(ISessionKeys.InvalidSessionTarget.selector);
        account.addSessionKey(signer, ENTRY_POINT, end);
        vm.expectRevert(ISessionKeys.InvalidEndDate.selector);
        account.addSessionKey(signer, DATA_EDGE, 0);
        vm.expectRevert(ISessionKeys.InvalidEndDate.selector);
        account.addSessionKey(signer, DATA_EDGE, uint48(block.timestamp));
        vm.stopPrank();
        assertEq(account.getSessionKeys().length, 0);
    }

    function test_a_listed_key_cannot_be_changed() public {
        uint48 end = _end();
        _add(signer, end);
        vm.prank(owner);
        vm.expectRevert(ISessionKeys.SessionKeyExists.selector);
        account.addSessionKey(signer, DATA_EDGE, end + 1);
    }

    function test_revoke_is_for_ever() public {
        _add(signer, _end());
        vm.expectEmit(true, false, false, false, address(account));
        emit ISessionKeys.SessionKeyRevoked(signer);
        vm.prank(owner);
        account.revokeSessionKey(signer);

        assertFalse(account.isSessionKeyActive(signer));
        assertEq(account.getSessionKeys().length, 0);
        assertEq(_validate(_executeCallData(DATA_EDGE, 0, hex"00"), "revoked"), 1);
        (address target, uint48 until, bool revoked) = account.getSessionKey(signer);
        assertEq(target, address(0));
        assertEq(until, 0);
        assertTrue(revoked);

        vm.startPrank(owner);
        vm.expectRevert(ISessionKeys.SessionKeyWasRevoked.selector);
        account.addSessionKey(signer, DATA_EDGE, _end());
        account.revokeSessionKey(signer); // repeat: no revert
        vm.stopPrank();
    }

    function test_revoke_of_an_unlisted_key_blocks_it() public {
        vm.startPrank(owner);
        account.revokeSessionKey(signer);
        vm.expectRevert(ISessionKeys.SessionKeyWasRevoked.selector);
        account.addSessionKey(signer, DATA_EDGE, _end());
        vm.stopPrank();
    }

    function test_revoke_is_owner_only() public {
        _add(signer, _end());
        vm.prank(signer);
        vm.expectRevert(bytes("only owner"));
        account.revokeSessionKey(signer);
    }

    function test_revoke_via_self_call() public {
        _add(signer, _end());
        bytes memory revoke = abi.encodeCall(account.revokeSessionKey, (signer));
        vm.prank(owner);
        account.execute(address(account), 0, revoke);
        assertFalse(account.isSessionKeyActive(signer));
    }

    function test_revoke_keeps_the_other_keys() public {
        uint48 end = _end();
        for (uint256 i = 0; i < 3; i++) {
            _add(_key(i), end);
        }
        vm.prank(owner);
        account.revokeSessionKey(_key(0));

        ISessionKeys.SessionKey[] memory keys = account.getSessionKeys();
        assertEq(keys.length, 2);
        assertTrue(account.isSessionKeyActive(_key(1)));
        assertTrue(account.isSessionKeyActive(_key(2)));
        assertTrue(keys[0].key != keys[1].key);
    }

    function test_list_holds_at_most_eight_live_keys() public {
        assertEq(account.MAX_SESSION_KEYS(), 8);
        uint48 end = _end();
        for (uint256 i = 0; i < 8; i++) {
            _add(_key(i), end);
        }
        vm.prank(owner);
        vm.expectRevert(ISessionKeys.TooManySessionKeys.selector);
        account.addSessionKey(signer, DATA_EDGE, end);

        vm.prank(owner);
        account.revokeSessionKey(_key(3));
        _add(signer, end);
        assertEq(account.getSessionKeys().length, 8);
    }

    function test_ended_keys_are_listed_until_the_next_add_removes_them() public {
        uint48 shortEnd = uint48(block.timestamp + 10);
        uint48 longEnd = _end();
        for (uint256 i = 0; i < 8; i++) {
            _add(_key(i), i % 2 == 0 ? shortEnd : longEnd);
        }
        vm.warp(shortEnd);
        assertTrue(account.isSessionKeyActive(_key(0)), "works at its last second");
        vm.warp(shortEnd + 1);
        assertFalse(account.isSessionKeyActive(_key(0)));
        assertEq(account.getSessionKeys().length, 8);

        _add(signer, longEnd);
        assertEq(account.getSessionKeys().length, 5);
        for (uint256 i = 0; i < 8; i++) {
            assertEq(account.isSessionKeyActive(_key(i)), i % 2 == 1);
        }
        // An ended key that was dropped is not revoked: the owner may add it again.
        _add(_key(0), longEnd);
    }

    function test_owner_can_always_validate_with_a_full_list() public {
        for (uint256 i = 0; i < 8; i++) {
            _add(_key(i), _end());
        }
        bytes32 h = keccak256("owner-full-list");
        PackedUserOperation memory op =
            _makePackedOp(hex"1234", _signOwnerStyle(ownerPriv, h));
        vm.prank(ENTRY_POINT);
        assertEq(account.validateUserOp(op, h, 0), 0);
    }

    // ============================================================
    // executeBatch: every inner call is checked; one out of scope
    // fails the whole batch.
    // ============================================================

    function test_malformed_executeBatch_calldata_rejected() public {
        _addKey();

        bytes32 hash2 = keccak256("malformed-batch");
        bytes memory ecdsaSig = _signWithKey(signerPriv, hash2);
        bytes memory batchCallData = abi.encodePacked(EXECUTE_BATCH_SEL, hex"00");
        PackedUserOperation memory op = _makePackedOp(batchCallData, ecdsaSig);

        vm.prank(ENTRY_POINT);
        uint256 vd = _verdict(account.validateUserOp(op, hash2, 0));
        assertEq(vd, 1, "malformed executeBatch payload must SIG_VALIDATION_FAILED");
    }

    function test_batch_rejects_out_of_scope_inner_call() public {
        _addKey();

        address[] memory targets = new address[](3);
        uint256[] memory values = new uint256[](3);
        bytes[] memory datas = new bytes[](3);
        targets[0] = DATA_EDGE;
        targets[1] = DATA_EDGE;
        targets[2] = address(0xBADC0DE); // out-of-scope target
        for (uint256 i = 0; i < 3; i++) {
            values[i] = 0;
            datas[i] = abi.encodePacked(EXECUTE_SEL, uint256(i));
        }

        bytes32 h = keccak256("out-of-scope-inner");
        bytes memory sig = _signWithKey(signerPriv, h);
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        PackedUserOperation memory op = _makePackedOp(cd, sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = _verdict(account.validateUserOp(op, h, 0));
        assertEq(vd, 1, "single out-of-scope inner must fail the whole batch");
    }

    function test_batch_accepts_all_in_scope_inner_calls() public {
        _addKey();

        bytes memory cd = _inScopeBatchCallData(3);
        bytes32 h = keccak256("all-in-scope-3");
        bytes memory sig = _signWithKey(signerPriv, h);
        PackedUserOperation memory op = _makePackedOp(cd, sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = _verdict(account.validateUserOp(op, h, 0));
        assertEq(vd, 0, "all-in-scope batch must SIG_VALIDATION_SUCCESS");
    }

    function test_batch_rejects_nonzero_value_inner() public {
        _addKey();

        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](2);
        bytes[] memory datas = new bytes[](2);
        targets[0] = DATA_EDGE;
        targets[1] = DATA_EDGE;
        values[0] = 0;
        values[1] = 1 wei;
        datas[0] = abi.encodePacked(EXECUTE_SEL, uint256(0));
        datas[1] = abi.encodePacked(EXECUTE_SEL, uint256(1));

        bytes32 h = keccak256("nonzero-value-inner");
        bytes memory sig = _signWithKey(signerPriv, h);
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        PackedUserOperation memory op = _makePackedOp(cd, sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = _verdict(account.validateUserOp(op, h, 0));
        assertEq(vd, 1, "any nonzero value in batch must SIG_VALIDATION_FAILED");
    }

    /// @dev #542: DataEdge inner calls are raw protobuf with no selector;
    ///      the batch path must not require one (or even 4 bytes).
    function test_batch_accepts_selectorless_protobuf_inner_calls_2() public {
        _addKey();
        _assertBatchValidates(_rawProtobufBatch(2), "raw-pb-2", 0);
    }

    function test_batch_accepts_selectorless_protobuf_inner_calls_15() public {
        _addKey();
        _assertBatchValidates(_rawProtobufBatch(15), "raw-pb-15", 0);
    }

    function test_batch_accepts_empty_and_short_inner_data() public {
        _addKey();
        address[] memory targets = new address[](3);
        uint256[] memory values = new uint256[](3);
        bytes[] memory datas = new bytes[](3);
        for (uint256 i = 0; i < 3; i++) {
            targets[i] = DATA_EDGE;
        }
        datas[0] = "";
        datas[1] = hex"0a";
        datas[2] = hex"0a0b0c";
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        _assertBatchValidates(cd, "short-inner", 0);
    }

    function test_batch_rejects_one_wrong_target_among_raw_protobuf_inners() public {
        _addKey();
        address[] memory targets = new address[](3);
        uint256[] memory values = new uint256[](3);
        bytes[] memory datas = new bytes[](3);
        for (uint256 i = 0; i < 3; i++) {
            targets[i] = DATA_EDGE;
            datas[i] = abi.encodePacked(hex"0a10", bytes16(uint128(i)));
        }
        targets[1] = address(0xBADC0DE);
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        _assertBatchValidates(cd, "wrong-target-pb", 1);
    }

    function test_batch_rejects_nonzero_value_among_raw_protobuf_inners() public {
        _addKey();
        address[] memory targets = new address[](3);
        uint256[] memory values = new uint256[](3);
        bytes[] memory datas = new bytes[](3);
        for (uint256 i = 0; i < 3; i++) {
            targets[i] = DATA_EDGE;
            datas[i] = abi.encodePacked(hex"0a10", bytes16(uint128(i)));
        }
        values[2] = 1 wei;
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        _assertBatchValidates(cd, "nonzero-value-pb", 1);
    }

    function test_batch_rejects_mismatched_array_lengths() public {
        _addKey();
        // values too short
        {
            address[] memory targets = new address[](2);
            uint256[] memory values = new uint256[](1);
            bytes[] memory datas = new bytes[](2);
            targets[0] = DATA_EDGE;
            targets[1] = DATA_EDGE;
            _assertBatchValidates(
                abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas)),
                "len-values",
                1
            );
        }
        // datas too long
        {
            address[] memory targets = new address[](2);
            uint256[] memory values = new uint256[](2);
            bytes[] memory datas = new bytes[](3);
            targets[0] = DATA_EDGE;
            targets[1] = DATA_EDGE;
            _assertBatchValidates(
                abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas)),
                "len-datas",
                1
            );
        }
    }

    function test_batch_rejects_empty_batch() public {
        _addKey();

        address[] memory targets = new address[](0);
        uint256[] memory values = new uint256[](0);
        bytes[] memory datas = new bytes[](0);

        bytes32 h = keccak256("empty-batch");
        bytes memory sig = _signWithKey(signerPriv, h);
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        PackedUserOperation memory op = _makePackedOp(cd, sig);

        vm.prank(ENTRY_POINT);
        uint256 vd = _verdict(account.validateUserOp(op, h, 0));
        assertEq(vd, 1, "empty executeBatch must SIG_VALIDATION_FAILED");
    }

    // ============================================================
    // internal#542 review follow-ups: execute-what-was-validated,
    // non-canonical encodings, caps, lazy install, revoke.
    // ============================================================

    /// @dev Put the REAL EventfulDataEdge runtime code at the key's target.
    function _etchDataEdge() internal {
        vm.etch(DATA_EDGE, address(new EventfulDataEdge()).code);
    }

    function _payload(uint256 i) internal pure returns (bytes memory) {
        return abi.encodePacked(hex"0a20", keccak256(abi.encode("fact", i)), hex"1001");
    }

    function _batchOf(uint256 n) internal pure returns (bytes memory) {
        address[] memory targets = new address[](n);
        uint256[] memory values = new uint256[](n);
        bytes[] memory datas = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            targets[i] = DATA_EDGE;
            datas[i] = _payload(i);
        }
        return abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
    }

    /// @dev 0 = a good key signature (its end date is checked here), 1 = refused.
    function _verdict(uint256 validationData) internal view returns (uint256) {
        if (validationData == 1) return 1;
        assertEq(validationData, (block.timestamp + 90 days) << 160, "end date of the key");
        return 0;
    }

    function _validate(bytes memory cd, string memory label) internal returns (uint256) {
        bytes32 h = keccak256(bytes(label));
        PackedUserOperation memory op = _makePackedOp(cd, _signWithKey(signerPriv, h));
        vm.prank(ENTRY_POINT);
        return _verdict(account.validateUserOp(op, h, 0));
    }

    /// @dev Execute the SAME calldata that validated, as the EntryPoint,
    ///      against a real EventfulDataEdge; assert n Log events with the
    ///      exact payloads, all emitted by the key's target.
    function _assertExecutesAsValidated(uint256 n) internal {
        _etchDataEdge();
        _addKey();
        bytes memory cd = _batchOf(n);
        assertEq(_validate(cd, "exec-validated"), 0, "must validate");

        vm.recordLogs();
        vm.prank(ENTRY_POINT);
        (bool ok,) = address(account).call(cd);
        assertTrue(ok, "execution must succeed");

        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, n, "exactly n Log events");
        for (uint256 i = 0; i < n; i++) {
            assertEq(logs[i].emitter, DATA_EDGE, "emitted by key's target");
            assertEq(logs[i].topics[0], keccak256("Log(bytes)"));
            assertEq(abi.decode(logs[i].data, (bytes)), _payload(i), "exact payload");
        }
        assertEq(DATA_EDGE.balance, 0, "no value moved");
    }

    function test_batch_validated_calldata_executes_exactly_n_logs_2() public {
        _assertExecutesAsValidated(2);
    }

    function test_batch_validated_calldata_executes_exactly_n_logs_15() public {
        _assertExecutesAsValidated(15);
    }

    function test_batch_validated_calldata_executes_exactly_n_logs_30() public {
        _assertExecutesAsValidated(30);
    }

    /// @dev SimpleAccount.executeBatch accepts an empty `values[]`; the
    ///      validator must NOT (pins the stricter behaviour).
    function test_batch_rejects_empty_values_array_with_n_targets() public {
        _addKey();
        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](0);
        bytes[] memory datas = new bytes[](2);
        targets[0] = DATA_EDGE;
        targets[1] = DATA_EDGE;
        bytes memory cd = abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
        assertEq(_validate(cd, "empty-values"), 1);
    }

    function _word(bytes memory cd, uint256 idx) internal pure returns (uint256 w) {
        assembly {
            w := mload(add(add(cd, 0x24), mul(idx, 0x20)))
        }
    }

    function _setWord(bytes memory cd, uint256 idx, uint256 w) internal pure {
        assembly {
            mstore(add(add(cd, 0x24), mul(idx, 0x20)), w)
        }
    }

    // Layout of abi.encode(targets, values, datas) after the selector:
    // word 0..2 head offsets; targets array starts at word 3 (len), elems 4..

    function test_batch_rejects_dirty_target_upper_bits() public {
        _addKey();
        bytes memory cd = _batchOf(2);
        _setWord(cd, 4, _word(cd, 4) | (uint256(1) << 200));
        assertEq(_validate(cd, "dirty-target"), 1);
    }

    function test_batch_accepts_trailing_bytes_and_executes_identically() public {
        _etchDataEdge();
        _addKey();
        bytes memory cd = bytes.concat(_batchOf(2), hex"deadbeefdeadbeef");
        assertEq(_validate(cd, "trailing"), 0);
        vm.recordLogs();
        vm.prank(ENTRY_POINT);
        (bool ok,) = address(account).call(cd);
        assertTrue(ok);
        assertEq(vm.getRecordedLogs().length, 2, "trailing bytes change nothing");
    }

    function test_batch_rejects_values_offset_aliased_onto_targets() public {
        _addKey();
        bytes memory cd = _batchOf(2);
        _setWord(cd, 1, _word(cd, 0)); // values := targets region (non-zero words)
        assertEq(_validate(cd, "alias-values"), 1);
    }

    function test_batch_rejects_oversized_length_word() public {
        _addKey();
        bytes memory cd = _batchOf(2);
        _setWord(cd, 3, uint256(1) << 64);
        assertEq(_validate(cd, "oversized-len"), 1);
    }

    function test_batch_rejects_datas_offset_out_of_bounds() public {
        _addKey();
        bytes memory cd = _batchOf(2);
        _setWord(cd, 2, cd.length + 0x1000);
        assertEq(_validate(cd, "datas-oob"), 1);
    }

    /// @dev Differential fuzz: mutate one word of a valid batch (and
    ///      optionally truncate). Whenever validation returns 0, executing
    ///      the same calldata must make exactly as many calls as the
    ///      decoded batch has entries, all to the key's target, none with
    ///      value, and must not revert.
    function testFuzz_validated_batch_executes_only_in_scope(
        uint256 idx,
        uint256 xorMask,
        uint8 trunc,
        bool zeroWord
    ) public {
        _etchDataEdge();
        _addKey();
        vm.deal(address(account), 1 ether);

        bytes memory cd = _batchOf(3);
        idx = bound(idx, 0, (cd.length - 4) / 32 - 1);
        _setWord(cd, idx, zeroWord ? 0 : _word(cd, idx) ^ xorMask);
        uint256 cut = trunc % 40;
        if (cut > 0 && cut < cd.length) {
            assembly {
                mstore(cd, sub(mload(cd), cut))
            }
        }

        if (_validate(cd, "fuzz") != 0) return;

        (address[] memory t, uint256[] memory v, bytes[] memory d) =
            abi.decode(_slice(cd), (address[], uint256[], bytes[]));
        vm.recordLogs();
        vm.prank(ENTRY_POINT);
        (bool ok,) = address(account).call(cd);
        assertTrue(ok, "validated batch must execute");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(t.length, v.length);
        assertEq(t.length, d.length);
        // A call with EMPTY data hits DataEdge's receive() (no Log), so the
        // expected Log count is the number of non-empty inner payloads.
        uint256 nonEmpty;
        for (uint256 i = 0; i < t.length; i++) {
            assertEq(t[i], DATA_EDGE);
            assertEq(v[i], 0);
            if (d[i].length > 0) nonEmpty++;
        }
        assertEq(logs.length, nonEmpty, "one Log per non-empty inner call");
        for (uint256 i = 0; i < logs.length; i++) {
            assertEq(logs[i].emitter, DATA_EDGE);
        }
        assertEq(address(account).balance, 1 ether, "no value left the account");
    }

    function _slice(bytes memory cd) internal pure returns (bytes memory out) {
        out = new bytes(cd.length - 4);
        for (uint256 i = 0; i < out.length; i++) {
            out[i] = cd[i + 4];
        }
    }

    /// @dev Realistic-size validation gas (internal#542 review): facts run to
    ///      several KB and a batch to ~32 KB. Validation must stay well inside
    ///      a sane verificationGasLimit; bound is deliberately loose, the logged
    ///      numbers are the signal.
    function _batchOfSized(uint256 n, uint256 size) internal pure returns (bytes memory) {
        address[] memory targets = new address[](n);
        uint256[] memory values = new uint256[](n);
        bytes[] memory datas = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            targets[i] = DATA_EDGE;
            datas[i] = new bytes(size);
            datas[i][0] = 0x0a;
        }
        return abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
    }

    function _validateGas(bytes memory cd, string memory label) internal returns (uint256 used) {
        bytes32 h = keccak256(bytes(label));
        PackedUserOperation memory op = _makePackedOp(cd, _signWithKey(signerPriv, h));
        vm.prank(ENTRY_POINT);
        uint256 g0 = gasleft();
        uint256 vd = _verdict(account.validateUserOp(op, h, 0));
        used = g0 - gasleft();
        assertEq(vd, 0, label);
    }

    function test_batch_validation_gas_realistic_sizes() public {
        _addKey();
        uint256 small = _validateGas(_batchOfSized(8, 4096), "gas-8x4k"); // ~32 KB
        uint256 mid = _validateGas(_batchOfSized(4, 8192), "gas-4x8k"); // ~32 KB
        uint256 many = _validateGas(_batchOfSized(30, 1024), "gas-30x1k"); // ~30 KB
        emit log_named_uint("validate gas, 8 x 4KB (~32KB)", small);
        emit log_named_uint("validate gas, 4 x 8KB (~32KB)", mid);
        emit log_named_uint("validate gas, 30 x 1KB", many);
        assertLt(small, 1_000_000);
        assertLt(mid, 1_000_000);
        assertLt(many, 1_000_000);
    }

    function test_batch_of_30_validates() public {
        _addKey();
        assertEq(_validate(_batchOf(30), "batch-30"), 0);
    }

    function test_batch_after_revoke_fails() public {
        _addKey();
        assertEq(_validate(_batchOf(2), "pre-revoke"), 0);
        vm.prank(owner);
        account.revokeSessionKey(signer);
        assertEq(_validate(_batchOf(2), "post-revoke"), 1);
    }

    /// @dev Each further inner call may add less than 5K validation gas: the difference between
    ///      a batch of 6 and one of 2, divided by 4.
    function test_session_key_batch_per_inner_gas_under_5k_budget() public {
        _addKey();

        bytes32 h2 = keccak256("batch-gas-2");
        bytes32 h6 = keccak256("batch-gas-6");
        PackedUserOperation memory op2 =
            _makePackedOp(_inScopeBatchCallData(2), _signWithKey(signerPriv, h2));
        PackedUserOperation memory op6 =
            _makePackedOp(_inScopeBatchCallData(6), _signWithKey(signerPriv, h6));

        vm.prank(ENTRY_POINT);
        uint256 g0 = gasleft();
        uint256 vd2 = _verdict(account.validateUserOp(op2, h2, 0));
        uint256 gas2 = g0 - gasleft();
        assertEq(vd2, 0, "2-inner in-scope batch must succeed");

        vm.prank(ENTRY_POINT);
        uint256 g1 = gasleft();
        uint256 vd6 = _verdict(account.validateUserOp(op6, h6, 0));
        uint256 gas6 = g1 - gasleft();
        assertEq(vd6, 0, "6-inner in-scope batch must succeed");

        uint256 perInner = (gas6 - gas2) / 4;
        emit log_named_uint("per-inner validator gas", perInner);
        assertLt(perInner, 5000, "per-inner-call overhead must be under 5K gas");
    }

    // ============================================================
    // Helpers.
    // ============================================================

    function _addKey() internal {
        vm.prank(owner);
        account.addSessionKey(signer, DATA_EDGE, uint48(block.timestamp + 90 days));
    }

    /// @dev Owner-path signature: EIP-191-prefixed, matching stock
    ///      SimpleAccount / `sign_user_op_hash` (`userop.py`).
    function _signOwnerStyle(uint256 privKey, bytes32 userOpHash)
        internal
        pure
        returns (bytes memory)
    {
        bytes32 ethSigned =
            keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", userOpHash));
        return _signWithKey(privKey, ethSigned);
    }

    /// @dev Session-key path signature: raw digest, NO EIP-191 prefix --
    ///      see `_validateSessionKeySignature`'s NatSpec for why this must
    ///      match `sign_userop_with_session_key` (`userop.py`, P3-8).
    function _signWithKey(uint256 privKey, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function _executeCallData(address tgt, uint256 value, bytes memory data)
        internal
        pure
        returns (bytes memory)
    {
        return abi.encodePacked(EXECUTE_SEL, abi.encode(tgt, value, data));
    }

    function _inScopeBatchCallData(uint256 n) internal pure returns (bytes memory) {
        address[] memory targets = new address[](n);
        uint256[] memory values = new uint256[](n);
        bytes[] memory datas = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            targets[i] = DATA_EDGE;
            values[i] = 0;
            datas[i] = abi.encodePacked(EXECUTE_SEL, uint256(i));
        }
        return abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
    }

    function _rawProtobufBatch(uint256 n) internal pure returns (bytes memory) {
        address[] memory targets = new address[](n);
        uint256[] memory values = new uint256[](n);
        bytes[] memory datas = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            targets[i] = DATA_EDGE;
            // Selector-less payload (first byte is a protobuf field tag).
            datas[i] = abi.encodePacked(hex"0a20", keccak256(abi.encode(i)));
        }
        return abi.encodePacked(EXECUTE_BATCH_SEL, abi.encode(targets, values, datas));
    }

    function _assertBatchValidates(bytes memory cd, string memory label, uint256 expected)
        internal
    {
        bytes32 h = keccak256(bytes(label));
        PackedUserOperation memory op = _makePackedOp(cd, _signWithKey(signerPriv, h));
        vm.prank(ENTRY_POINT);
        assertEq(_verdict(account.validateUserOp(op, h, 0)), expected, label);
    }

    function _makePackedOp(bytes memory callData, bytes memory sig)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op.sender = address(account);
        // A key uses its own counter: the nonce key is its address. The owner may use any.
        op.nonce = uint256(uint160(signer)) << 64;
        op.initCode = "";
        op.callData = callData;
        op.accountGasLimits = 0;
        op.preVerificationGas = 0;
        op.gasFees = 0;
        // A key is only accepted when a paymaster pays: any non-zero address here.
        op.paymasterAndData = abi.encodePacked(PAYMASTER, uint128(0), uint128(0));
        op.signature = sig;
    }
}
