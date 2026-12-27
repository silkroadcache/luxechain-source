package config

import (
	"slices"
	"testing"

	"github.com/stretchr/testify/require"

	cosmosevmutils "github.com/cosmos/evm/utils"
	evmtypes "github.com/cosmos/evm/x/vm/types"

	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
)

func init() { SetBech32Prefixes(sdk.GetConfig()) }

// The native LUXE ERC-20 address stays unblocked on purpose: blocking it makes its WETH-style
// deposit() revert (see BlockedAddresses). Static precompiles,
// Ethereum precompiles and module accounts stay blocked.
func TestBlockedAddresses(t *testing.T) {
	blocked := BlockedAddresses()

	native := cosmosevmutils.Bech32StringFromHexAddress(LuxeNativeERC20)
	require.Equal(t, "luxe1amhwamhwamhwamhwamhwamhwamhwamhww0k6uk", native)
	require.False(t, blocked[native], "native ERC-20 must stay unblocked so deposit() works")

	for _, p := range evmtypes.AvailableStaticPrecompiles {
		require.True(t, blocked[cosmosevmutils.Bech32StringFromHexAddress(p)], "static precompile %s", p)
	}
	require.True(t, blocked[cosmosevmutils.Bech32StringFromHexAddress("0x0000000000000000000000000000000000000001")], "ecrecover")
	for name := range GetMaccPerms() {
		require.True(t, blocked[authtypes.NewModuleAddress(name).String()], "module account %s", name)
	}
}

// Building the list must not modify the EVM library's own slice.
func TestBlockedAddressesDoesNotMutateLibraryState(t *testing.T) {
	before := slices.Clone(evmtypes.AvailableStaticPrecompiles)
	beforeCap := cap(evmtypes.AvailableStaticPrecompiles)
	for i := 0; i < 3; i++ {
		_ = BlockedAddresses()
	}
	require.Equal(t, before, evmtypes.AvailableStaticPrecompiles)
	require.Equal(t, beforeCap, cap(evmtypes.AvailableStaticPrecompiles))
}
