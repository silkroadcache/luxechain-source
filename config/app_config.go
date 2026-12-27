package config

import (
	"maps"
	"sort"

	corevm "github.com/ethereum/go-ethereum/core/vm"

	cosmosevmserverconfig "github.com/cosmos/evm/server/config"
	cosmosevmutils "github.com/cosmos/evm/utils"
	erc20types "github.com/cosmos/evm/x/erc20/types"
	feemarkettypes "github.com/cosmos/evm/x/feemarket/types"
	evmtypes "github.com/cosmos/evm/x/vm/types"
	ibctransfertypes "github.com/cosmos/ibc-go/v11/modules/apps/transfer/types"

	clienthelpers "cosmossdk.io/client/v2/helpers"

	serverconfig "github.com/cosmos/cosmos-sdk/server/config"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
)

func MustGetDefaultNodeHome() string {
	defaultNodeHome, err := clienthelpers.GetNodeHomeDirectory(".luxechain")
	if err != nil {
		panic(err)
	}
	return defaultNodeHome
}

// module account permissions
var maccPerms = map[string][]string{
	authtypes.FeeCollectorName:     nil,
	distrtypes.ModuleName:          nil,
	ibctransfertypes.ModuleName:    {authtypes.Minter, authtypes.Burner},
	minttypes.ModuleName:           {authtypes.Minter},
	stakingtypes.BondedPoolName:    {authtypes.Burner, authtypes.Staking},
	stakingtypes.NotBondedPoolName: {authtypes.Burner, authtypes.Staking},
	govtypes.ModuleName:            {authtypes.Burner},

	// Cosmos EVM modules
	evmtypes.ModuleName:       {authtypes.Minter, authtypes.Burner},
	feemarkettypes.ModuleName: nil,
	erc20types.ModuleName:     {authtypes.Minter, authtypes.Burner},
}

// BlockedAddresses returns all the app's blocked account addresses.
//
// Note, this includes:
//   - module accounts
//   - Ethereum's native precompiled smart contracts
//   - Cosmos EVM' available static precompiled contracts
//
// The native LUXE ERC-20 precompile (0xEeee…EEeE) is deliberately NOT blocked: its WETH-style
// deposit() receives LUXE through an EVM value transfer and returns it, and blocking the address
// makes deposit() revert, breaking standard DeFi integrations. Cosmos-side transfers to it (bank,
// vesting, reward withdrawal, ERC-20 conversion, IBC) are refused separately, without touching
// EVM execution, by app/native_erc20_guard.go.
func BlockedAddresses() map[string]bool {
	blockedAddrs := make(map[string]bool)

	maccPerms := GetMaccPerms()
	accs := make([]string, 0, len(maccPerms))
	for acc := range maccPerms {
		accs = append(accs, acc)
	}
	sort.Strings(accs)

	for _, acc := range accs {
		blockedAddrs[authtypes.NewModuleAddress(acc).String()] = true
	}

	// Copy rather than append to the library's slice, which could write into its backing array.
	blockedPrecompilesHex := make([]string, 0, len(evmtypes.AvailableStaticPrecompiles)+len(corevm.PrecompiledAddressesOsaka))
	blockedPrecompilesHex = append(blockedPrecompilesHex, evmtypes.AvailableStaticPrecompiles...)
	for _, addr := range corevm.PrecompiledAddressesOsaka {
		blockedPrecompilesHex = append(blockedPrecompilesHex, addr.Hex())
	}

	for _, precompile := range blockedPrecompilesHex {
		blockedAddrs[cosmosevmutils.Bech32StringFromHexAddress(precompile)] = true
	}

	return blockedAddrs
}

// GetMaccPerms returns a copy of the module account permissions
func GetMaccPerms() map[string][]string {
	return maps.Clone(maccPerms)
}

type EVMAppConfig struct {
	serverconfig.Config

	EVM     cosmosevmserverconfig.EVMConfig
	JSONRPC cosmosevmserverconfig.JSONRPCConfig
	TLS     cosmosevmserverconfig.TLSConfig
}

// InitAppConfig helps to override default appConfig template and configs.
// return "", nil if no custom configuration is required for the application.
func InitAppConfig(denom string, evmChainID uint64) (string, interface{}) {
	// Optionally allow the chain developer to overwrite the SDK's default
	// server config.
	srvCfg := serverconfig.DefaultConfig()
	// The SDK's default minimum gas price is set to "" (empty value) inside
	// app.toml. If left empty by validators, the node will halt on startup.
	// However, the chain developer can set a default app.toml value for their
	// validators here.
	//
	// In summary:
	// - if you leave srvCfg.MinGasPrices = "", all validators MUST tweak their
	//   own app.toml config,
	// - if you set srvCfg.MinGasPrices non-empty, validators CAN tweak their
	//   own app.toml to override, or use this default value.
	//
	// LuxeChain sets 0 here; the fee market's base fee floor (1 gwei) is what prices gas.
	srvCfg.MinGasPrices = "0" + denom

	// Krakatoa, Cosmos EVM's app-side mempool, holds EVM transactions with nonce gaps until they
	// can run (several MetaMask transactions sent at once). It needs max-txs >= 0 here and
	// mempool.type = "app" in config.toml (set in cmd/luxechaind/cmd/root.go); the node refuses to
	// start if only one of the two is set. 0 = no extra cap on the Cosmos side of the pool.
	srvCfg.Mempool.MaxTxs = 0

	evmCfg := cosmosevmserverconfig.DefaultEVMConfig()
	evmCfg.EVMChainID = evmChainID

	customAppConfig := EVMAppConfig{
		Config:  *srvCfg,
		EVM:     *evmCfg,
		JSONRPC: luxeJSONRPCConfig(),
		TLS:     *cosmosevmserverconfig.DefaultTLSConfig(),
	}

	return EVMAppTemplate, customAppConfig
}

const EVMAppTemplate = serverconfig.DefaultConfigTemplate + cosmosevmserverconfig.DefaultEVMConfigTemplate

// luxeJSONRPCConfig tightens the JSON-RPC defaults for nodes that end up publicly reachable.
func luxeJSONRPCConfig() cosmosevmserverconfig.JSONRPCConfig {
	c := *cosmosevmserverconfig.DefaultJSONRPCConfig()
	c.AllowInsecureUnlock = false // account unlocking over HTTP is never needed
	c.MaxOpenConnections = 1000   // default 0 means unlimited
	c.BatchRequestLimit = 100     // default 1000
	return c
}
