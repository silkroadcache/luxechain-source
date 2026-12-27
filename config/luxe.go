package config

import "strings"

// LuxeChain network constants.
const (
	// AppName is the chain software name.
	AppName = "LuxeChain"

	// LuxeDenom is the base on-chain unit. 1 LUXE = 10^18 aluxe, the same 18 decimals as
	// ETH and as the LUXE ERC-20 on Base, so EVM tools see native LUXE exactly like ETH.
	LuxeDenom        = "aluxe"
	LuxeDisplayDenom = "luxe"

	// LuxeEVMChainID is the EIP-155 chain ID wallets like MetaMask use for LuxeChain.
	// Check https://chainlist.org that it is still unclaimed, and register it, before mainnet.
	LuxeEVMChainID = 5893

	// LuxeTestnetEVMChainID is the EIP-155 chain ID of public testnets (Cosmos chain IDs that
	// contain "testnet", e.g. luxechain-testnet-1). A separate ID means a transaction signed on
	// the testnet can never be replayed on mainnet.
	LuxeTestnetEVMChainID = 58930

	// LuxeNativeERC20 is the ERC-20 interface for native LUXE (a native precompile, like WETH
	// but with no wrapping step).
	LuxeNativeERC20 = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"
)

// ExpectedEVMChainID returns the EVM chain ID a node of the given Cosmos chain should use:
// LuxeTestnetEVMChainID for testnets, LuxeEVMChainID for everything else.
func ExpectedEVMChainID(cosmosChainID string) uint64 {
	if strings.Contains(cosmosChainID, "testnet") {
		return LuxeTestnetEVMChainID
	}
	return LuxeEVMChainID
}
