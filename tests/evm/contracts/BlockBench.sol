// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Workloads for measuring worst-case block execution time.
/// Each function keeps doing one kind of work until the transaction's gas is nearly used up,
/// so one transaction with a ~30M gas limit fills a block with that work alone.
contract BlockBench {
    uint256 private constant RESERVE = 60_000; // gas kept back so the call can finish and return

    event Bench(bytes32 indexed a, bytes32 indexed b, bytes32 indexed c, bytes data);

    /// Arithmetic and jumps only: the cheapest opcodes, so the most of them per gas.
    function compute() external returns (uint256 x) {
        assembly {
            x := 1
            for { let i := 0 } gt(gas(), RESERVE) { i := add(i, 1) } { x := add(mul(x, 31), i) }
        }
        emit Bench(bytes32(x), 0, 0, "");
    }

    /// Cold reads of storage slots that don't exist (2,100 gas each).
    function sloadMissing(uint256 base) external returns (uint256 v) {
        assembly {
            for { let i := 0 } gt(gas(), RESERVE) { i := add(i, 1) } { v := xor(v, sload(add(base, i))) }
        }
        emit Bench(bytes32(v), 0, 0, "");
    }

    /// Writes to new storage slots (22,100 gas each). Returns how many were written.
    function sstoreNew(uint256 base) external returns (uint256 n) {
        assembly {
            for { } gt(gas(), RESERVE) { n := add(n, 1) } { sstore(add(base, n), add(n, 1)) }
        }
        emit Bench(bytes32(n), 0, 0, "");
    }

    /// Cold reads of slots that exist (written earlier by sstoreNew with the same base).
    function sloadExisting(uint256 base, uint256 count) external returns (uint256 v) {
        assembly {
            for { let i := 0 } and(lt(i, count), gt(gas(), RESERVE)) { i := add(i, 1) } { v := xor(v, sload(add(base, i))) }
        }
        emit Bench(bytes32(v), 0, 0, "");
    }

    /// Repeated keccak256 over a block of memory.
    function keccak(uint256 size) external returns (bytes32 h) {
        assembly {
            mstore(add(0x80, sub(size, 32)), 1) // expand memory once
            for { } gt(gas(), RESERVE) { } { h := keccak256(0x80, size) mstore(0x80, h) }
        }
        emit Bench(h, 0, 0, "");
    }

    /// Emits large logs until gas runs out (logs are stored with the block's results).
    function logs(uint256 size) external {
        bytes memory data = new bytes(size);
        while (gasleft() > RESERVE + size * 9 + 2_000) {
            emit Bench(bytes32(gasleft()), bytes32(uint256(1)), bytes32(uint256(2)), data);
        }
    }

    /// Calls `target` (a precompile or contract) with `data` over and over, giving each call
    /// `perCall` gas. Returns how many calls succeeded.
    function staticLoop(address target, bytes calldata data, uint256 perCall) external returns (uint256 ok) {
        bytes memory d = data;
        assembly {
            let len := mload(d)
            let ptr := add(d, 32)
            for { } gt(gas(), add(perCall, RESERVE)) { } {
                ok := add(ok, staticcall(perCall, target, ptr, len, 0, 0))
            }
        }
        emit Bench(bytes32(ok), 0, 0, "");
    }

    /// Deploys copies of a contract with `size` bytes of runtime code until gas runs out.
    function createBig(uint256 size) external returns (uint256 n) {
        // init code: return `size` bytes of zeroed memory as the runtime code
        bytes memory init = abi.encodePacked(hex"61", uint16(size), hex"6000f3");
        while (gasleft() > 32_000 + size * 200 + RESERVE + 20_000) {
            address a;
            assembly { a := create(0, add(init, 32), mload(init)) }
            if (a == address(0)) break;
            n++;
        }
        emit Bench(bytes32(n), 0, 0, "");
    }
}
