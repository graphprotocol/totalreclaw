// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {
    PackedUserOperation
} from "account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {IEntryPoint} from "account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {SimpleAccount} from "account-abstraction/contracts/samples/SimpleAccount.sol";
import {SimpleAccountFactory} from "account-abstraction/contracts/samples/SimpleAccountFactory.sol";
import {TotalReclawAccount} from "../contracts/TotalReclawAccount.sol";
import {ISessionKeys} from "../contracts/ISessionKeys.sol";

/// @dev Pays for every operation. Only for this local copy of the chain.
contract OpenPaymaster {
    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256)
        external
        pure
        returns (bytes memory, uint256)
    {
        return ("", 0);
    }
}

/**
 * @notice Whole operations through the real EntryPoint on a local copy of Gnosis, with the real
 *         account factory and the real staging storage contract. Nothing is broadcast: every
 *         change lives in the in-process fork. Override the RPC with `GNOSIS_RPC_URL`.
 */
contract TotalReclawAccountForkTest is Test {
    address internal constant REAL_ACCOUNT = 0x2c0CF74B2b76110708CA431796367779e3738250;
    address internal constant REAL_OWNER = 0x9858EfFD232B4033E47d90003D41EC34EcaEda94;
    SimpleAccountFactory internal constant FACTORY =
        SimpleAccountFactory(0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985);
    IEntryPoint internal constant ENTRY_POINT =
        IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    /// @dev Staging `EventfulDataEdgeV2`: emits `Log(msg.sender, msg.data)`.
    address internal constant DATA_EDGE = 0xd3Dce61eDBCFc76c781a617BEd722bBDC23a57C6;

    bytes32 internal constant ERC1967_IMPL_SLOT =
        0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;
    bytes32 internal constant LOG_TOPIC = keccak256("Log(address,bytes)");
    uint256 internal constant SALT = uint256(keccak256("totalreclaw.fork-test.v2"));

    /// @dev The signature clients send when they ask for a gas estimate.
    bytes internal constant DUMMY_SIGNATURE =
        hex"fffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c";

    TotalReclawAccount internal impl;
    address internal paymaster;
    address internal owner;
    uint256 internal ownerPriv;
    address internal key;
    uint256 internal keyPriv;
    /// @dev The account address of `owner`, before and after it exists.
    address payable internal account;

    function setUp() public {
        vm.createSelectFork(vm.envOr("GNOSIS_RPC_URL", string("https://rpc.gnosischain.com")));
        impl = new TotalReclawAccount();
        (owner, ownerPriv) = makeAddrAndKey("fork-v2-owner");
        (key, keyPriv) = makeAddrAndKey("fork-v2-key");
        account = payable(FACTORY.getAddress(owner, SALT));
        vm.deal(account, 10 ether);
        paymaster = address(new OpenPaymaster());
        ENTRY_POINT.depositTo{value: 10 ether}(paymaster);
    }

    // ---- the real, already used account ------------------------------------

    function test_upgrade_preserves_the_real_account() public {
        SimpleAccount real = SimpleAccount(payable(REAL_ACCOUNT));
        assertEq(real.owner(), REAL_OWNER, "sanity");
        bytes32 slot0 = vm.load(REAL_ACCOUNT, bytes32(0));
        uint256 nonce = ENTRY_POINT.getNonce(REAL_ACCOUNT, 0);

        vm.prank(REAL_OWNER);
        real.upgradeToAndCall(address(impl), "");

        assertEq(real.owner(), REAL_OWNER);
        assertEq(vm.load(REAL_ACCOUNT, bytes32(0)), slot0);
        assertEq(ENTRY_POINT.getNonce(REAL_ACCOUNT, 0), nonce);
        assertEq(_implOf(REAL_ACCOUNT), address(impl));
        assertEq(TotalReclawAccount(payable(REAL_ACCOUNT)).getSessionKeys().length, 0);

        vm.prank(REAL_OWNER);
        real.execute(REAL_OWNER, 0, "");
        vm.prank(REAL_OWNER);
        real.upgradeToAndCall(address(impl), ""); // a second time is harmless
        assertEq(_implOf(REAL_ACCOUNT), address(impl));
    }

    // ---- connect in one operation -------------------------------------------

    function test_new_account_is_created_upgraded_and_given_a_key_in_one_operation() public {
        assertEq(account.code.length, 0, "sanity: not created yet");
        uint48 end = _end();
        PackedUserOperation memory op = _op(_connectCall(key, end));
        op.initCode = abi.encodePacked(
            address(FACTORY), abi.encodeCall(FACTORY.createAccount, (owner, SALT))
        );
        _sendAsOwner(op);

        _assertConnected(end);
        _sendAsKey(_keyOp(_rawBatch(3)));
    }

    function test_used_account_is_upgraded_and_given_a_key_in_one_operation() public {
        FACTORY.createAccount(owner, SALT);
        vm.recordLogs();
        _sendAsOwner(_op(_write(hex"0a01")));
        assertEq(_writes(), 1, "sanity: it writes before the upgrade");

        uint48 end = _end();
        _sendAsOwner(_op(_connectCall(key, end)));

        _assertConnected(end);
        vm.recordLogs();
        _sendAsKey(_keyOp(_rawBatch(15)));
        assertEq(_writes(), 15);
        vm.recordLogs();
        _sendAsOwner(_op(_write(hex"0a02")));
        assertEq(_writes(), 1, "the owner writes as before");
    }

    function test_second_key_needs_no_second_upgrade() public {
        _connect();
        (address key2, uint256 key2Priv) = makeAddrAndKey("fork-v2-key-2");
        _sendAsOwner(
            _op(_self(abi.encodeCall(TotalReclawAccount.addSessionKey, (key2, DATA_EDGE, _end()))))
        );
        vm.recordLogs();
        _send(_opFor(key2, _rawBatch(2)), key2Priv);
        _sendAsKey(_keyOp(_rawBatch(2)));
        assertEq(_writes(), 4);
    }

    // ---- the key's own counter ----------------------------------------------

    function test_the_key_uses_only_its_own_counter() public {
        _connect();
        PackedUserOperation memory revoke =
            _op(_self(abi.encodeCall(TotalReclawAccount.revokeSessionKey, (key))));
        _expectRefused(_op(_rawBatch(2)), keyPriv, "AA24 signature error");
        _sendAsKey(_keyOp(_rawBatch(2)));
        _sendAsKey(_keyOp(_rawBatch(2)));
        assertEq(ENTRY_POINT.getNonce(account, uint192(uint160(key))) & type(uint64).max, 2);
        _sendAsOwner(revoke);
        assertFalse(TotalReclawAccount(account).isSessionKeyActive(key));
    }

    // ---- end date and revoke ------------------------------------------------

    function test_the_chain_refuses_a_key_after_its_end_date() public {
        uint48 end = _connect();
        vm.warp(end);
        _sendAsKey(_keyOp(_rawBatch(2)));

        vm.warp(uint256(end) + 1);
        _expectRefused(_keyOp(_rawBatch(2)), keyPriv, "AA22 expired or not due");
        _sendAsOwner(_op(_write(hex"0a03")));
    }

    function test_revoke_stops_the_key() public {
        _connect();
        _sendAsOwner(_op(_self(abi.encodeCall(TotalReclawAccount.revokeSessionKey, (key)))));

        assertEq(TotalReclawAccount(account).getSessionKeys().length, 0);
        _expectRefused(_keyOp(_rawBatch(2)), keyPriv, "AA24 signature error");
    }

    function test_the_key_cannot_do_anything_but_write() public {
        _connect();
        bytes[] memory calls = new bytes[](7);
        calls[0] = _self(abi.encodeCall(SimpleAccount.execute, (DATA_EDGE, 0, "")));
        calls[1] = _self(abi.encodeCall(TotalReclawAccount.addSessionKey, (owner, DATA_EDGE, 1)));
        calls[2] = _self(abi.encodeCall(TotalReclawAccount.revokeSessionKey, (key)));
        calls[3] = abi.encodeCall(impl.upgradeToAndCall, (address(impl), ""));
        calls[4] = abi.encodeCall(SimpleAccount.execute, (DATA_EDGE, 1, ""));
        calls[5] = abi.encodeCall(SimpleAccount.execute, (key, 0, ""));
        calls[6] = abi.encodeCall(impl.withdrawDepositTo, (payable(key), 1));
        for (uint256 i = 0; i < calls.length; i++) {
            _expectRefused(_keyOp(calls[i]), keyPriv, "AA24 signature error");
        }
    }

    function test_the_key_needs_a_paymaster() public {
        _connect();
        uint256 balance = account.balance;
        PackedUserOperation memory op = _keyOp(_rawBatch(2));
        op.paymasterAndData = "";
        _expectRefused(op, keyPriv, "AA24 signature error");
        // 52 zero bytes: the EntryPoint reads them as "no paymaster" too.
        op.paymasterAndData = new bytes(52);
        _expectRefused(op, keyPriv, "AA24 signature error");
        assertEq(account.balance, balance);
        assertEq(ENTRY_POINT.balanceOf(account), 0, "nothing moved to the deposit");

        op = _op(_rawBatch(2));
        op.paymasterAndData = "";
        _sendAsOwner(op); // the owner may pay from the account
    }

    // ---- the owner is never locked out --------------------------------------

    function test_owner_keeps_control_across_upgrades() public {
        _connect();
        address stock = address(FACTORY.accountImplementation());

        _sendAsOwner(_op(_self(abi.encodeCall(impl.upgradeToAndCall, (stock, "")))));
        assertEq(_implOf(account), stock);
        _expectRefused(_keyOp(_rawBatch(2)), keyPriv, "AA24 signature error");
        vm.recordLogs();
        _sendAsOwner(_op(_write(hex"0a04")));
        assertEq(_writes(), 1);

        // Back again: the key list was kept in the account's storage.
        _sendAsOwner(_op(_self(abi.encodeCall(impl.upgradeToAndCall, (address(impl), "")))));
        assertTrue(TotalReclawAccount(account).isSessionKeyActive(key));
        _sendAsKey(_keyOp(_rawBatch(2)));

        // And without a bundler: the owner calls the account directly.
        vm.prank(owner);
        SimpleAccount(account).upgradeToAndCall(stock, "");
        assertEq(SimpleAccount(account).owner(), owner);
    }

    // ---- rules for validation code, and gas ---------------------------------

    /// @dev ERC-7562: validation may only use the account's own storage and no opcode that reads
    ///      the block or the environment.
    function test_validation_reads_only_own_storage_and_no_block_data() public {
        _connect();
        // A small batch: the trace keeps a copy of memory for every step.
        PackedUserOperation memory op = _keyOp(_rawBatch(2));
        bytes32 h = ENTRY_POINT.getUserOpHash(op);
        op.signature = _sign(keyPriv, h);

        vm.startStateDiffRecording();
        vm.startDebugTraceRecording();
        vm.prank(address(ENTRY_POINT));
        uint256 validationData = TotalReclawAccount(account).validateUserOp(op, h, 0);
        Vm.DebugStep[] memory steps = vm.stopAndReturnDebugTraceRecording();
        Vm.AccountAccess[] memory accesses = vm.stopAndReturnStateDiff();
        assertTrue(validationData != 1, "sanity: accepted");

        uint256 slots;
        for (uint256 i = 0; i < accesses.length; i++) {
            for (uint256 j = 0; j < accesses[i].storageAccesses.length; j++) {
                Vm.StorageAccess memory a = accesses[i].storageAccesses[j];
                if (a.account == address(this) || a.account == address(vm)) continue;
                assertEq(a.account, account, "storage of another contract");
                assertFalse(a.isWrite, "validation writes nothing");
                slots++;
            }
        }
        assertGt(slots, 0, "sanity: storage reads were recorded");

        // TIMESTAMP and friends: OP-011. SELFBALANCE/BALANCE: OP-080.
        bytes memory banned = hex"31323a4041424344454748494a5af0f5fefff4";
        uint64 base = steps[0].depth;
        uint256 inner;
        for (uint256 i = 0; i < steps.length; i++) {
            if (steps[i].depth <= base) continue;
            inner++;
            uint8 opcode = steps[i].opcode;
            // GAS is allowed only right before a call; DELEGATECALL is the proxy itself.
            if (opcode == 0x5a) {
                uint8 next = steps[i + 1].opcode;
                assertTrue(next == 0xf1 || next == 0xf4 || next == 0xfa, "GAS not before a call");
                continue;
            }
            if (opcode == 0xf4) continue;
            for (uint256 k = 0; k < banned.length; k++) {
                assertTrue(opcode != uint8(banned[k]), vm.toString(uint256(opcode)));
            }
        }
        assertGt(inner, 100, "sanity: the account's code was traced");
    }

    /// @dev Bundlers estimate gas with a dummy signature. It must not cost less than a real key
    ///      signature, or the operation runs out of gas.
    function test_estimate_with_dummy_signature_covers_a_key_signature() public {
        _connect();
        _assertDummyCovers(_write(hex"0a01"), "1 write");
        _assertDummyCovers(_rawBatch(15), "15 small writes");
        _assertDummyCovers(_sizedBatch(15, 2048), "15 x 2 KB");
    }

    // ---- gas numbers for the clients' estimates ------------------------------

    /// @dev A report, not a check: `GAS_REPORT=true forge test --match-test gas_report -vv`.
    ///      For each operation, the smallest limits the real EntryPoint still accepts with a real
    ///      signature. What a dummy signature costs beside it is asserted by the test above.
    /// forge-config: default.isolate = true
    function test_gas_report() public {
        vm.skip(!vm.envOr("GAS_REPORT", false));
        uint256 created = vm.snapshotState();

        PackedUserOperation memory first = _op(_connectCall(key, _end()));
        first.initCode = abi.encodePacked(
            address(FACTORY), abi.encodeCall(FACTORY.createAccount, (owner, SALT))
        );
        _report("connect, new account (create + upgrade + add)", first, ownerPriv);

        FACTORY.createAccount(owner, SALT);
        _report(
            "connect, existing account (upgrade + add)", _op(_connectCall(key, _end())), ownerPriv
        );
        _report("owner save of 15 before the upgrade", _op(_sizedBatch(15, 2048)), ownerPriv);

        vm.revertToState(created);
        _connect();
        _report("key save of 1 x 2 KB", _keyOp(_write(new bytes(2048))), keyPriv);
        _report("key save of 15 x 2 KB (our largest)", _keyOp(_sizedBatch(15, 2048)), keyPriv);
        _report("key save of 30 x 3.9 KB (bundler limit)", _keyOp(_sizedBatch(30, 3900)), keyPriv);
        _sendAsKey(_keyOp(_rawBatch(1)));
        _report(
            "key save of 1 x 2 KB, counter already used", _keyOp(_write(new bytes(2048))), keyPriv
        );
        _report(
            "key save of 15 x 2 KB, counter already used", _keyOp(_sizedBatch(15, 2048)), keyPriv
        );
        _report("owner save of 15 x 2 KB, upgraded", _op(_sizedBatch(15, 2048)), ownerPriv);
        _report(
            "revoke",
            _op(_self(abi.encodeCall(TotalReclawAccount.revokeSessionKey, (key)))),
            ownerPriv
        );
        (address key2,) = makeAddrAndKey("fork-v2-key-2");
        _report(
            "add a second key",
            _op(_self(abi.encodeCall(TotalReclawAccount.addSessionKey, (key2, DATA_EDGE, _end())))),
            ownerPriv
        );
    }

    function _report(string memory label, PackedUserOperation memory op, uint256 priv) internal {
        emit log(label);
        emit log_named_uint("  smallest verificationGasLimit", _smallest(op, priv, true));
        emit log_named_uint("  smallest callGasLimit", _smallest(op, priv, false));
    }

    /// @dev Bisects one limit; the other stays generous. Every try starts from the same state,
    ///      with nothing warm.
    function _smallest(PackedUserOperation memory op, uint256 priv, bool verification)
        internal
        returns (uint256 high)
    {
        uint256 low = 1_000;
        high = 3_000_000;
        // Otherwise an operation that fails for another reason would be reported as "3,000,000".
        assertTrue(
            _passes(op, priv, verification ? high : 2_000_000, verification ? 3_000_000 : high),
            "the operation fails with a generous limit"
        );
        while (high - low > 100) {
            uint256 mid = (low + high) / 2;
            if (_passes(op, priv, verification ? mid : 2_000_000, verification ? 3_000_000 : mid)) {
                high = mid;
            } else {
                low = mid;
            }
        }
    }

    function _passes(
        PackedUserOperation memory op,
        uint256 priv,
        uint256 verificationGas,
        uint256 callGas
    ) internal returns (bool ok) {
        uint256 state = vm.snapshotState();
        op.accountGasLimits = bytes32((verificationGas << 128) | callGas);
        bytes32 h = ENTRY_POINT.getUserOpHash(op);
        if (priv == ownerPriv) {
            h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
        }
        op.signature = _sign(priv, h);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.cool(account);
        vm.cool(address(impl));
        vm.cool(address(FACTORY));
        vm.cool(address(ENTRY_POINT));
        vm.cool(paymaster);
        vm.cool(DATA_EDGE);
        address bundler = makeAddr("bundler");
        vm.prank(bundler, bundler);
        vm.recordLogs();
        try ENTRY_POINT.handleOps(ops, payable(bundler)) {
            Vm.Log[] memory logs = vm.getRecordedLogs();
            bytes32 done = keccak256(
                "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"
            );
            for (uint256 i = 0; i < logs.length; i++) {
                if (logs[i].emitter == address(ENTRY_POINT) && logs[i].topics[0] == done) {
                    (, ok,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                }
            }
        } catch {
            ok = false;
        }
        vm.revertToState(state);
    }

    // ---- helpers ------------------------------------------------------------

    function _assertDummyCovers(bytes memory callData, string memory label) internal {
        PackedUserOperation memory op = _keyOp(callData);
        bytes32 h = ENTRY_POINT.getUserOpHash(op);
        uint256 dummy = _validationGas(op, h, DUMMY_SIGNATURE);
        uint256 real = _validationGas(op, h, _sign(keyPriv, h));
        emit log_named_uint(string.concat(label, ", dummy signature"), dummy);
        emit log_named_uint(string.concat(label, ", key signature"), real);
        assertLt(real, dummy + 500, label);
    }

    function _validationGas(PackedUserOperation memory op, bytes32 h, bytes memory sig)
        internal
        returns (uint256 used)
    {
        op.signature = sig;
        // Same starting state for both: every slot and address cold.
        vm.cool(account);
        vm.prank(address(ENTRY_POINT));
        uint256 before = gasleft();
        TotalReclawAccount(account).validateUserOp(op, h, 0);
        used = before - gasleft();
    }

    function _end() internal view returns (uint48) {
        return uint48(block.timestamp + 90 days);
    }

    function _connect() internal returns (uint48 end) {
        FACTORY.createAccount(owner, SALT);
        end = _end();
        _sendAsOwner(_op(_connectCall(key, end)));
        _assertConnected(end);
    }

    function _assertConnected(uint48 end) internal view {
        assertEq(_implOf(account), address(impl), "upgraded");
        assertEq(SimpleAccount(account).owner(), owner, "owner unchanged");
        ISessionKeys.SessionKey[] memory keys = TotalReclawAccount(account).getSessionKeys();
        assertEq(keys.length, 1);
        assertEq(keys[0].key, key);
        assertEq(keys[0].target, DATA_EDGE);
        assertEq(keys[0].validUntil, end);
    }

    function _connectCall(address newKey, uint48 end) internal view returns (bytes memory) {
        bytes memory add =
            abi.encodeCall(TotalReclawAccount.addSessionKey, (newKey, DATA_EDGE, end));
        return _self(abi.encodeCall(impl.upgradeToAndCall, (address(impl), add)));
    }

    function _self(bytes memory data) internal view returns (bytes memory) {
        return abi.encodeCall(SimpleAccount.execute, (account, 0, data));
    }

    function _write(bytes memory payload) internal pure returns (bytes memory) {
        return abi.encodeCall(SimpleAccount.execute, (DATA_EDGE, 0, payload));
    }

    /// @dev Raw payloads, no function selector: what the clients send.
    function _rawBatch(uint256 n) internal pure returns (bytes memory) {
        return _sizedBatch(n, 34);
    }

    function _sizedBatch(uint256 n, uint256 size) internal pure returns (bytes memory) {
        address[] memory targets = new address[](n);
        uint256[] memory values = new uint256[](n);
        bytes[] memory datas = new bytes[](n);
        for (uint256 i = 0; i < n; i++) {
            targets[i] = DATA_EDGE;
            datas[i] = new bytes(size);
            datas[i][0] = 0x0a;
            datas[i][1] = bytes1(uint8(i));
        }
        return abi.encodeCall(SimpleAccount.executeBatch, (targets, values, datas));
    }

    function _op(bytes memory callData) internal view returns (PackedUserOperation memory op) {
        op.sender = account;
        op.nonce = ENTRY_POINT.getNonce(account, 0);
        op.callData = callData;
        op.accountGasLimits = bytes32((uint256(1_500_000) << 128) | 1_500_000);
        op.preVerificationGas = 100_000;
        op.gasFees = bytes32((uint256(1 gwei) << 128) | 2 gwei);
        op.paymasterAndData =
            abi.encodePacked(paymaster, uint128(100_000), uint128(100_000));
    }

    /// @dev A session key has its own counter: the nonce key is its address.
    function _opFor(address signer, bytes memory callData)
        internal
        view
        returns (PackedUserOperation memory op)
    {
        op = _op(callData);
        op.nonce = ENTRY_POINT.getNonce(account, uint192(uint160(signer)));
    }

    function _keyOp(bytes memory callData) internal view returns (PackedUserOperation memory) {
        return _opFor(key, callData);
    }

    function _send(PackedUserOperation memory op, uint256 priv) internal {
        bytes32 h = ENTRY_POINT.getUserOpHash(op);
        if (priv == ownerPriv) {
            h = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", h));
        }
        op.signature = _sign(priv, h);
        _handle(op);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        address bundler = makeAddr("bundler");
        vm.prank(bundler, bundler);
        vm.recordLogs();
        ENTRY_POINT.handleOps(ops, payable(bundler));
        _checkSuccess();
    }

    uint256 internal writesSeen;

    /// @dev `handleOps` does not revert when the account's call fails: read the event.
    function _checkSuccess() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 done = keccak256(
            "UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)"
        );
        bool found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == DATA_EDGE && logs[i].topics[0] == LOG_TOPIC) {
                assertEq(logs[i].topics[1], bytes32(uint256(uint160(address(account)))));
                writesSeen++;
            }
            if (logs[i].emitter == address(ENTRY_POINT) && logs[i].topics[0] == done) {
                (, bool success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertTrue(success, "the account's call failed");
                found = true;
            }
        }
        assertTrue(found, "no UserOperationEvent");
        vm.recordLogs();
    }

    /// @dev Writes seen in all operations since the last call of this function.
    function _writes() internal returns (uint256 n) {
        n = writesSeen;
        writesSeen = 0;
    }

    function _sendAsOwner(PackedUserOperation memory op) internal {
        _send(op, ownerPriv);
    }

    function _sendAsKey(PackedUserOperation memory op) internal {
        uint256 balance = account.balance;
        _send(op, keyPriv);
        assertEq(account.balance, balance, "the account paid nothing");
    }

    function _expectRefused(PackedUserOperation memory op, uint256 priv, string memory reason)
        internal
    {
        op.signature = _sign(priv, ENTRY_POINT.getUserOpHash(op));
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        address bundler = makeAddr("bundler");
        vm.prank(bundler, bundler);
        try ENTRY_POINT.handleOps(ops, payable(bundler)) {
            fail();
        } catch (bytes memory err) {
            // FailedOp(uint256,string) or FailedOpWithRevert(uint256,string,bytes)
            bytes memory rest = new bytes(err.length - 4);
            for (uint256 i = 0; i < rest.length; i++) {
                rest[i] = err[i + 4];
            }
            string memory got;
            if (bytes4(err) == IEntryPoint.FailedOp.selector) {
                (, got) = abi.decode(rest, (uint256, string));
            } else {
                assertEq(bytes4(err), IEntryPoint.FailedOpWithRevert.selector);
                (, got,) = abi.decode(rest, (uint256, string, bytes));
            }
            assertEq(got, reason);
        }
    }

    function _sign(uint256 priv, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(priv, digest);
        return abi.encodePacked(r, s, v);
    }

    function _implOf(address a) internal view returns (address) {
        return address(uint160(uint256(vm.load(a, ERC1967_IMPL_SLOT))));
    }
}
