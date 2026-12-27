// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice A test token for LuxeChain's testnet pools (for example "Test USD", tUSD). Fixed supply
/// minted once to `to`; no owner, no minting later. It has no value and is not a stablecoin.
contract TestToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(string memory name_, string memory symbol_, uint8 decimals_, uint256 supply, address to) ERC20(name_, symbol_) {
        _decimals = decimals_;
        _mint(to, supply);
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }
}
