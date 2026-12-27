// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.28;

/// @notice Test-only contract that drives Cosmos EVM precompiles into failure paths, to check
/// that a reverted EVM call never leaves Cosmos-module side effects behind (invariant I4).
/// Not for deployment on a public network.

struct Coin {
    string denom;
    uint256 amount;
}

interface IStaking {
    function delegate(address delegatorAddress, string calldata validatorAddress, uint256 amount)
        external
        returns (bool);
    function undelegate(address delegatorAddress, string calldata validatorAddress, uint256 amount)
        external
        returns (int64);
    function delegation(address delegatorAddress, string calldata validatorAddress)
        external
        view
        returns (uint256 shares, Coin memory balance);
}

interface IDistribution {
    function fundCommunityPool(address depositor, Coin[] calldata amount) external returns (bool);
}

enum VoteOption {
    Unspecified,
    Yes,
    Abstain,
    No,
    NoWithVeto
}

interface IGov {
    function deposit(address depositor, uint64 proposalId, Coin[] calldata amount) external returns (bool);
    function vote(address voter, uint64 proposalId, VoteOption option, string calldata metadata)
        external
        returns (bool);
}

struct Height {
    uint64 revisionNumber;
    uint64 revisionHeight;
}

interface IICS20 {
    function transfer(
        string memory sourcePort,
        string memory sourceChannel,
        string memory denom,
        uint256 amount,
        address sender,
        string memory receiver,
        Height memory timeoutHeight,
        uint64 timeoutTimestamp,
        string memory memo
    ) external returns (uint64 nextSequence);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
}

contract PrecompileProbe {
    IStaking internal constant STAKING = IStaking(0x0000000000000000000000000000000000000800);
    IDistribution internal constant DISTRIBUTION = IDistribution(0x0000000000000000000000000000000000000801);
    IICS20 internal constant ICS20 = IICS20(0x0000000000000000000000000000000000000802);
    IGov internal constant GOV = IGov(0x0000000000000000000000000000000000000805);
    IERC20 internal constant NATIVE_LUXE = IERC20(0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE);

    receive() external payable {}

    // ---- positive controls: the same calls without a revert must take effect --------------

    function delegate(string calldata validator, uint256 amount) public {
        require(STAKING.delegate(address(this), validator, amount), "delegate failed");
    }

    function fundPool(uint256 amount) public {
        Coin[] memory coins = new Coin[](1);
        coins[0] = Coin("aluxe", amount);
        require(DISTRIBUTION.fundCommunityPool(address(this), coins), "fund failed");
    }

    function nativeTransfer(address to, uint256 amount) public {
        require(NATIVE_LUXE.transfer(to, amount), "transfer failed");
    }

    function govDeposit(uint64 proposalId, uint256 amount) public {
        Coin[] memory coins = new Coin[](1);
        coins[0] = Coin("aluxe", amount);
        require(GOV.deposit(address(this), proposalId, coins), "deposit failed");
    }

    function govVote(uint64 proposalId) public {
        require(GOV.vote(address(this), proposalId, VoteOption.Yes, ""), "vote failed");
    }

    function ics20Transfer(string calldata channel, uint256 amount, string calldata receiver, uint64 timeoutNs)
        public
    {
        ICS20.transfer("transfer", channel, "aluxe", amount, address(this), receiver, Height(0, 0), timeoutNs, "");
    }

    function delegatedAmount(string calldata validator) external view returns (uint256) {
        (, Coin memory balance) = STAKING.delegation(address(this), validator);
        return balance.amount;
    }

    // ---- A: precompile call, then revert in the same frame (whole tx fails) ----------------

    function delegateThenRevert(string calldata validator, uint256 amount) public {
        delegate(validator, amount);
        revert("probe: revert after delegate");
    }

    function fundPoolThenRevert(uint256 amount) public {
        fundPool(amount);
        revert("probe: revert after fundCommunityPool");
    }

    function nativeTransferThenRevert(address to, uint256 amount) public {
        nativeTransfer(to, amount);
        revert("probe: revert after native transfer");
    }

    function govDepositThenRevert(uint64 proposalId, uint256 amount) public {
        govDeposit(proposalId, amount);
        revert("probe: revert after gov deposit");
    }

    function govVoteThenRevert(uint64 proposalId) public {
        govVote(proposalId);
        revert("probe: revert after gov vote");
    }

    function ics20TransferThenRevert(string calldata channel, uint256 amount, string calldata receiver, uint64 timeoutNs)
        public
    {
        ics20Transfer(channel, amount, receiver, timeoutNs);
        revert("probe: revert after ICS-20 transfer");
    }

    function valueAndDelegateThenRevert(address payable to, string calldata validator, uint256 amount) public {
        (bool ok,) = to.call{value: amount}("");
        require(ok, "value send failed");
        delegate(validator, amount);
        revert("probe: revert after value send + delegate");
    }

    // ---- B: the same, inside a sub-call that reverts while the outer tx SUCCEEDS -----------
    // Partial-state-write bugs show up exactly here: the inner frame's precompile writes must
    // be rolled back even though the transaction as a whole commits.

    function delegateInRevertedSubcall(string calldata validator, uint256 amount) external returns (bool caught) {
        try this.delegateThenRevert(validator, amount) {} catch { caught = true; }
    }

    function fundPoolInRevertedSubcall(uint256 amount) external returns (bool caught) {
        try this.fundPoolThenRevert(amount) {} catch { caught = true; }
    }

    function nativeTransferInRevertedSubcall(address to, uint256 amount) external returns (bool caught) {
        try this.nativeTransferThenRevert(to, amount) {} catch { caught = true; }
    }

    function govDepositInRevertedSubcall(uint64 proposalId, uint256 amount) external returns (bool caught) {
        try this.govDepositThenRevert(proposalId, amount) {} catch { caught = true; }
    }

    function govVoteInRevertedSubcall(uint64 proposalId) external returns (bool caught) {
        try this.govVoteThenRevert(proposalId) {} catch { caught = true; }
    }

    function ics20TransferInRevertedSubcall(
        string calldata channel,
        uint256 amount,
        string calldata receiver,
        uint64 timeoutNs
    ) external returns (bool caught) {
        try this.ics20TransferThenRevert(channel, amount, receiver, timeoutNs) {} catch { caught = true; }
    }

    function valueAndDelegateInRevertedSubcall(address payable to, string calldata validator, uint256 amount)
        external
        returns (bool caught)
    {
        try this.valueAndDelegateThenRevert(to, validator, amount) {} catch { caught = true; }
    }

    /// One successful delegation, then a reverted sub-call that delegates again: only the first
    /// may stick.
    function delegateThenRevertedSubcall(string calldata validator, uint256 amount) external {
        delegate(validator, amount);
        try this.delegateThenRevert(validator, amount) {} catch {}
    }

    // ---- C: precompile call limit (20 per tx) -----------------------------------------------

    /// Attempts `attempts` delegations, each in its own try/catch so rejected calls don't stop
    /// the loop. Returns how many succeeded; the limit must hold however many are attempted
    /// (GHSA-wm4f-qpxp-rch4: counter wraparound).
    function delegateManyTimes(string calldata validator, uint256 amount, uint256 attempts)
        external
        returns (uint256 succeeded)
    {
        for (uint256 i = 0; i < attempts; i++) {
            try STAKING.delegate(address(this), validator, amount) returns (bool ok) {
                if (ok) succeeded++;
            } catch {}
        }
        emit Delegations(succeeded);
    }

    /// Up to the limit inside a sub-call that then reverts: none may stick.
    function delegateManyInRevertedSubcall(string calldata validator, uint256 amount, uint256 count)
        external
        returns (bool caught)
    {
        try this.delegateManyThenRevert(validator, amount, count) {} catch { caught = true; }
    }

    function delegateManyThenRevert(string calldata validator, uint256 amount, uint256 count) public {
        for (uint256 i = 0; i < count; i++) {
            delegate(validator, amount);
        }
        revert("probe: revert after many delegates");
    }

    event Delegations(uint256 succeeded);
}
