package app

import (
	"encoding/json"

	erc20 "github.com/cosmos/evm/x/erc20"
	erc20types "github.com/cosmos/evm/x/erc20/types"
	"github.com/cosmos/evm/x/feemarket"
	feemarkettypes "github.com/cosmos/evm/x/feemarket/types"
	"github.com/cosmos/evm/x/vm"
	evmtypes "github.com/cosmos/evm/x/vm/types"

	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/types/module"
	"github.com/cosmos/cosmos-sdk/x/bank"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/cosmos/cosmos-sdk/x/gov"
	govtypes "github.com/cosmos/cosmos-sdk/x/gov/types"
	"github.com/cosmos/cosmos-sdk/x/mint"
	minttypes "github.com/cosmos/cosmos-sdk/x/mint/types"
	"github.com/cosmos/cosmos-sdk/x/slashing"
	slashingtypes "github.com/cosmos/cosmos-sdk/x/slashing/types"
	"github.com/cosmos/cosmos-sdk/x/staking"
	stakingtypes "github.com/cosmos/cosmos-sdk/x/staking/types"
)

// `luxechaind init` builds genesis from each module basic's DefaultGenesis, not from
// LuxeApp.DefaultGenesis. These wrappers embed the real modules, so every other method
// (including CLI commands) is unchanged, and override only DefaultGenesis with the
// builders in genesis.go.

type luxeBank struct{ bank.AppModule }

func (m luxeBank) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewBankGenesisState(cdc, m.AppModule.DefaultGenesis(cdc)))
}

type luxeMint struct{ mint.AppModule }

func (luxeMint) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewMintGenesisState())
}

type luxeVM struct{ vm.AppModule }

func (luxeVM) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewEVMGenesisState())
}

type luxeERC20 struct{ erc20.AppModule }

func (luxeERC20) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewErc20GenesisState())
}

type luxeFeeMarket struct{ feemarket.AppModule }

func (luxeFeeMarket) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewFeeMarketGenesisState())
}

type luxeGov struct{ gov.AppModuleBasic }

func (luxeGov) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewGovGenesisState())
}

type luxeStaking struct{ staking.AppModuleBasic }

func (luxeStaking) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewStakingGenesisState())
}

type luxeSlashing struct{ slashing.AppModule }

func (luxeSlashing) DefaultGenesis(cdc codec.JSONCodec) json.RawMessage {
	return cdc.MustMarshalJSON(NewSlashingGenesisState())
}

// luxeGenesisOverrides returns the module basics whose DefaultGenesis is LuxeChain's.
func luxeGenesisOverrides(mm *module.Manager) map[string]module.AppModuleBasic {
	return map[string]module.AppModuleBasic{
		banktypes.ModuleName:      luxeBank{mm.Modules[banktypes.ModuleName].(bank.AppModule)},
		minttypes.ModuleName:      luxeMint{mm.Modules[minttypes.ModuleName].(mint.AppModule)},
		evmtypes.ModuleName:       luxeVM{mm.Modules[evmtypes.ModuleName].(vm.AppModule)},
		erc20types.ModuleName:     luxeERC20{mm.Modules[erc20types.ModuleName].(erc20.AppModule)},
		feemarkettypes.ModuleName: luxeFeeMarket{mm.Modules[feemarkettypes.ModuleName].(feemarket.AppModule)},
		slashingtypes.ModuleName:  luxeSlashing{mm.Modules[slashingtypes.ModuleName].(slashing.AppModule)},
		stakingtypes.ModuleName:   luxeStaking{},
		govtypes.ModuleName:       luxeGov{gov.NewAppModuleBasic(nil)},
	}
}
