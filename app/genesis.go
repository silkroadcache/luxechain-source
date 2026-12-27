package app

import (
	"encoding/json"
	"time"

	sdkmath "cosmossdk.io/math"

	erc20types "github.com/cosmos/evm/x/erc20/types"
	feemarkettypes "github.com/cosmos/evm/x/feemarket/types"
	evmtypes "github.com/cosmos/evm/x/vm/types"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	govv1 "github.com/cosmos/cosmos-sdk/x/gov/types/v1"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"

	"luxechain/config"
)

// GenesisState is the application genesis: raw JSON per module, keyed by module name.
type GenesisState map[string]json.RawMessage

// LuxeChain's default genesis values. Each builder starts from the module's own default and
// changes only what LuxeChain needs. genesis_defaults.go wires them into `luxechaind init`.
//
// Many SDK defaults assume a 6-decimal coin. LUXE has 18 decimals, so any amount-based
// default (deposits, fees) is set explicitly here; otherwise it would be near zero.
// app_test.go checks each security-relevant value.

// luxe returns n whole LUXE in aluxe (10^18 aluxe per LUXE).
func luxe(n int64) sdkmath.Int {
	return sdkmath.NewInt(n).Mul(sdkmath.NewIntWithDecimal(1, 18))
}

// NewBankGenesisState adds LUXE's denomination metadata to an existing bank genesis. The
// EVM reads it at genesis to learn the native coin's decimals; wallets and explorers use it
// for display.
func NewBankGenesisState(cdc codec.JSONCodec, raw json.RawMessage) *banktypes.GenesisState {
	var bankGenState banktypes.GenesisState
	cdc.MustUnmarshalJSON(raw, &bankGenState)
	bankGenState.DenomMetadata = []banktypes.Metadata{{
		Description: "The native token of LuxeChain",
		DenomUnits: []*banktypes.DenomUnit{
			{Denom: config.LuxeDenom, Exponent: 0, Aliases: []string{"attoluxe"}},
			{Denom: config.LuxeDisplayDenom, Exponent: 18},
		},
		Base:    config.LuxeDenom,
		Display: config.LuxeDisplayDenom,
		Name:    "LuxeCoin",
		Symbol:  "LUXE",
	}}
	return &bankGenState
}

// NewMintGenesisState fixes the supply: zero inflation. Validators earn transaction fees.
func NewMintGenesisState() *minttypes.GenesisState {
	g := minttypes.DefaultGenesisState()
	g.Params.MintDenom = config.LuxeDenom
	zero := sdkmath.LegacyZeroDec()
	g.Minter.Inflation = zero
	g.Params.InflationRateChange = zero
	g.Params.InflationMax = zero
	g.Params.InflationMin = zero
	// A second, independent cap: the mint module itself never mints past 1B LUXE.
	g.Params.MaxSupply = MaxSupply
	return g
}

// NewEVMGenesisState sets LUXE as the EVM's native coin and includes the standard
// preinstalled contracts (Create2, Multicall3, Permit2, Safe factory, EIP-2935).
//
// The static precompiles LuxeChain uses are enabled: all of Cosmos EVM's except the ICS-02
// light-client router (0x…0807, new in v0.7), which LuxeChain doesn't need. Precompiles are the
// highest-risk EVM code, and governance can switch any of them off.
func NewEVMGenesisState() *evmtypes.GenesisState {
	g := evmtypes.DefaultGenesisState()
	g.Params.EvmDenom = config.LuxeDenom
	g.Params.ExtendedDenomOptions = &evmtypes.ExtendedDenomOptions{ExtendedDenom: config.LuxeDenom}
	g.Params.ActiveStaticPrecompiles = activeStaticPrecompiles()
	g.Preinstalls = evmtypes.DefaultPreinstalls
	return g
}

// NewErc20GenesisState exposes native LUXE as an ERC-20 at a fixed address (no wrapping)
// and requires governance to register any other ERC-20 contract as a Cosmos coin.
func NewErc20GenesisState() *erc20types.GenesisState {
	g := erc20types.DefaultGenesisState()
	g.TokenPairs = []erc20types.TokenPair{{
		Erc20Address:  config.LuxeNativeERC20,
		Denom:         config.LuxeDenom,
		Enabled:       true,
		ContractOwner: erc20types.OWNER_MODULE,
	}}
	g.NativePrecompiles = []string{config.LuxeNativeERC20}
	g.Params.PermissionlessRegistration = false
	return g
}

// NewFeeMarketGenesisState keeps EIP-1559 fees on and floors the base fee at 1 gwei
// (10^9 aluxe per gas), so spam can't become nearly free on a quiet chain.
func NewFeeMarketGenesisState() *feemarkettypes.GenesisState {
	g := feemarkettypes.DefaultGenesisState()
	g.Params.NoBaseFee = false
	g.Params.MinGasPrice = sdkmath.LegacyNewDec(1_000_000_000)
	return g
}

// NewGovGenesisState sizes proposal deposits for 18-decimal LUXE: 10,000 LUXE (50,000 for
// expedited proposals), with 25% required when a proposal is submitted.
func NewGovGenesisState() *govv1.GenesisState {
	g := govv1.DefaultGenesisState()
	g.Params.MinDeposit = sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, luxe(10_000)))
	g.Params.ExpeditedMinDeposit = sdk.NewCoins(sdk.NewCoin(config.LuxeDenom, luxe(50_000)))
	g.Params.MinInitialDepositRatio = sdkmath.LegacyNewDecWithPrec(25, 2).String()
	return g
}

// NewStakingGenesisState bonds LUXE and sets a 5% minimum validator commission, which
// prevents a race to the bottom that pushes out smaller, independent validators.
func NewStakingGenesisState() *stakingtypes.GenesisState {
	g := stakingtypes.DefaultGenesisState()
	g.Params.BondDenom = config.LuxeDenom
	g.Params.MinCommissionRate = sdkmath.LegacyNewDecWithPrec(5, 2)
	return g
}

// NewSlashingGenesisState jails a validator that misses more than half of the last 10,000
// blocks (~5.5 hours at 2-second blocks), slashing 0.01% and jailing for 10 minutes.
// Double-signing keeps the SDK default: 5% and permanent tombstoning.
func NewSlashingGenesisState() *slashingtypes.GenesisState {
	g := slashingtypes.DefaultGenesisState()
	g.Params.SignedBlocksWindow = 10_000
	g.Params.SlashFractionDowntime = sdkmath.LegacyNewDecWithPrec(1, 4)
	g.Params.DowntimeJailDuration = 10 * time.Minute
	return g
}

// activeStaticPrecompiles is Cosmos EVM's list without the ICS-02 client router.
func activeStaticPrecompiles() []string {
	var out []string
	for _, a := range evmtypes.AvailableStaticPrecompiles {
		if a != evmtypes.ICS02PrecompileAddress {
			out = append(out, a)
		}
	}
	return out
}
