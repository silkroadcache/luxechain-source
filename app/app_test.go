package app

import (
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/require"

	dbm "github.com/cosmos/cosmos-db"

	erc20types "github.com/cosmos/evm/x/erc20/types"
	feemarkettypes "github.com/cosmos/evm/x/feemarket/types"
	evmtypes "github.com/cosmos/evm/x/vm/types"

	"cosmossdk.io/log/v2"
	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/baseapp"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/server"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"

	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	"luxechain/config"
)

// LuxeChain's default genesis must use LUXE everywhere and expose native LUXE as an ERC-20.
func TestDefaultGenesisUsesLuxe(t *testing.T) {
	app, _ := setup(false, 5, "luxechain-test-1", config.EVMChainID)
	gen := app.DefaultGenesis()

	var evmGen evmtypes.GenesisState
	require.NoError(t, app.AppCodec().UnmarshalJSON(gen[evmtypes.ModuleName], &evmGen))
	require.Equal(t, config.LuxeDenom, evmGen.Params.EvmDenom)

	var mintGen minttypes.GenesisState
	require.NoError(t, app.AppCodec().UnmarshalJSON(gen[minttypes.ModuleName], &mintGen))
	require.Equal(t, config.LuxeDenom, mintGen.Params.MintDenom)
	require.True(t, mintGen.Params.MaxSupply.Equal(MaxSupply), "mint max_supply must be 1B LUXE (0 would be unlimited)")

	// The ICS-02 light-client router precompile stays off; the other precompiles are on.
	require.NotContains(t, evmGen.Params.ActiveStaticPrecompiles, evmtypes.ICS02PrecompileAddress)
	require.Contains(t, evmGen.Params.ActiveStaticPrecompiles, evmtypes.StakingPrecompileAddress)
	require.Contains(t, evmGen.Params.ActiveStaticPrecompiles, evmtypes.ICS20PrecompileAddress)

	var erc20Gen erc20types.GenesisState
	require.NoError(t, app.AppCodec().UnmarshalJSON(gen[erc20types.ModuleName], &erc20Gen))
	require.Len(t, erc20Gen.TokenPairs, 1)
	require.Equal(t, config.LuxeDenom, erc20Gen.TokenPairs[0].Denom)
	require.Equal(t, config.LuxeNativeERC20, erc20Gen.TokenPairs[0].Erc20Address)
	require.Equal(t, []string{config.LuxeNativeERC20}, erc20Gen.NativePrecompiles)

	// No leftover example tokens from the template.
	raw, err := json.Marshal(gen)
	require.NoError(t, err)
	for _, s := range []string{"aatom", "atest", "WEVMOS"} {
		require.NotContains(t, string(raw), s)
	}
}

func TestAddressPrefixAndChainID(t *testing.T) {
	require.Equal(t, "luxe", sdk.GetConfig().GetBech32AccountAddrPrefix())
	require.Equal(t, "luxevaloper", sdk.GetConfig().GetBech32ValidatorAddrPrefix())
	require.EqualValues(t, 5893, config.EVMChainID)
	require.Equal(t, config.LuxeDenom, config.LuxeCoinInfo.Denom)
	require.EqualValues(t, 18, config.LuxeCoinInfo.Decimals)
}

// Every module, including IBC and the EVM modules, must have its consensus version
// recorded at genesis, or the first software upgrade would re-initialize it.
func TestModuleVersionsRecordedAtGenesis(t *testing.T) {
	app, ctx := testApp(t)
	vm, err := app.UpgradeKeeper.GetModuleVersionMap(ctx)
	require.NoError(t, err)
	for name, m := range app.ModuleManager.Modules {
		if v, ok := m.(module.HasConsensusVersion); ok {
			require.Equal(t, v.ConsensusVersion(), vm[name], "module %s", name)
		}
	}
}

// Security-relevant defaults. SDK defaults assume 6-decimal coins
// and would be near zero with 18-decimal LUXE.
func TestSecureGenesisDefaults(t *testing.T) {
	app, _ := setup(false, 5, "luxechain-test-1", config.EVMChainID)
	gen := app.DefaultGenesis()
	cdc := app.AppCodec()
	oneLUXE := sdkmath.NewIntWithDecimal(1, 18)

	var govGen govv1.GenesisState
	require.NoError(t, cdc.UnmarshalJSON(gen[govtypes.ModuleName], &govGen))
	require.True(t, sdk.Coins(govGen.Params.MinDeposit).AmountOf(config.LuxeDenom).GTE(oneLUXE.MulRaw(1000)), "gov deposit must be >= 1,000 LUXE")
	require.True(t, sdk.Coins(govGen.Params.ExpeditedMinDeposit).AmountOf(config.LuxeDenom).GT(sdk.Coins(govGen.Params.MinDeposit).AmountOf(config.LuxeDenom)))
	require.NotEqual(t, "0.000000000000000000", govGen.Params.MinInitialDepositRatio)

	var stakingGen stakingtypes.GenesisState
	require.NoError(t, cdc.UnmarshalJSON(gen[stakingtypes.ModuleName], &stakingGen))
	require.Equal(t, config.LuxeDenom, stakingGen.Params.BondDenom)
	require.True(t, stakingGen.Params.MinCommissionRate.IsPositive())

	var slashingGen slashingtypes.GenesisState
	require.NoError(t, cdc.UnmarshalJSON(gen[slashingtypes.ModuleName], &slashingGen))
	require.GreaterOrEqual(t, slashingGen.Params.SignedBlocksWindow, int64(10_000))

	var fmGen feemarkettypes.GenesisState
	require.NoError(t, cdc.UnmarshalJSON(gen[feemarkettypes.ModuleName], &fmGen))
	require.True(t, fmGen.Params.MinGasPrice.IsPositive(), "base fee floor must be set")

	var erc20Gen erc20types.GenesisState
	require.NoError(t, cdc.UnmarshalJSON(gen[erc20types.ModuleName], &erc20Gen))
	require.False(t, erc20Gen.Params.PermissionlessRegistration)
}

// With mempool.max-txs = -1 (LuxeChain's default is 0, which enables it) the EVM mempool is not created. Shutting
// the node down must still close the app (and its database) instead of panicking on a nil mempool.
func TestCloseWithoutEVMMempool(t *testing.T) {
	appOptions := make(simtestutil.AppOptionsMap, 0)
	appOptions[flags.FlagHome] = defaultNodeHome
	appOptions[server.FlagMempoolMaxTxs] = -1
	app := NewLuxeApp(log.NewNopLogger(), dbm.NewMemDB(), true, appOptions, baseapp.SetChainID("luxechain-test-1"))

	require.Nil(t, app.EVMMempool, "max-txs = -1 disables the EVM mempool")
	require.NotPanics(t, func() { require.NoError(t, app.Close()) })
}

// With the EVM mempool enabled, Close shuts it down too.
func TestCloseWithEVMMempool(t *testing.T) {
	app, _ := setup(false, 5, "luxechain-test-1", config.EVMChainID)
	require.NotNil(t, app.EVMMempool)
	require.NotPanics(t, func() { require.NoError(t, app.Close()) })
}
