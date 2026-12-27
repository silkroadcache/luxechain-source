package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/cosmos/cosmos-sdk/client/flags"
	svrcmd "github.com/cosmos/cosmos-sdk/server/cmd"
	sdk "github.com/cosmos/cosmos-sdk/types"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"

	"luxechain/config"
)

func init() {
	// main() normally does this before building the root command.
	sdk.DefaultBondDenom = config.LuxeDenom
	config.SetBech32Prefixes(sdk.GetConfig())
}

type mapOpts map[string]interface{}

func (m mapOpts) Get(k string) interface{} { return m[k] }

// `luxechaind init` must write LuxeChain's genesis: bounded block gas and LUXE-denominated,
// security-relevant defaults.
func TestInitWritesLuxeGenesis(t *testing.T) {
	home := t.TempDir()
	root := NewRootCmd()
	root.SetArgs([]string{"init", "test-node", "--chain-id", "luxechain-test-1", "--home", home})
	require.NoError(t, svrcmd.Execute(root, "luxechaind", home))

	gen, err := genutiltypes.AppGenesisFromFile(filepath.Join(home, "config", "genesis.json"))
	require.NoError(t, err)
	require.Equal(t, "luxechain-test-1", gen.ChainID)
	require.EqualValues(t, DefaultBlockMaxGas, gen.Consensus.Params.Block.MaxGas)

	var state map[string]json.RawMessage
	require.NoError(t, json.Unmarshal(gen.AppState, &state))
	var parsed struct {
		Staking struct {
			Params struct {
				BondDenom string `json:"bond_denom"`
			} `json:"params"`
		} `json:"staking"`
		Mint struct {
			Minter struct {
				Inflation string `json:"inflation"`
			} `json:"minter"`
		} `json:"mint"`
		Evm struct {
			Params struct {
				EvmDenom string `json:"evm_denom"`
			} `json:"params"`
		} `json:"evm"`
		Bank struct {
			DenomMetadata []struct {
				Symbol string `json:"symbol"`
			} `json:"denom_metadata"`
		} `json:"bank"`
		Feemarket struct {
			Params struct {
				MinGasPrice string `json:"min_gas_price"`
			} `json:"params"`
		} `json:"feemarket"`
	}
	require.NoError(t, json.Unmarshal(gen.AppState, &parsed))
	require.Equal(t, config.LuxeDenom, parsed.Staking.Params.BondDenom)
	require.Equal(t, "0.000000000000000000", parsed.Mint.Minter.Inflation)
	require.Equal(t, config.LuxeDenom, parsed.Evm.Params.EvmDenom)
	require.Len(t, parsed.Bank.DenomMetadata, 1)
	require.Equal(t, "LUXE", parsed.Bank.DenomMetadata[0].Symbol)
	require.Equal(t, "1000000000.000000000000000000", parsed.Feemarket.Params.MinGasPrice)
}

// The node resolves its chain ID from the --chain-id flag, then client.toml, then genesis.json.
func TestGetChainIDFromOpts(t *testing.T) {
	writeGenesis := func(t *testing.T, home, chainID string) {
		t.Helper()
		require.NoError(t, os.MkdirAll(filepath.Join(home, "config"), 0o755))
		g := genutiltypes.NewAppGenesisWithVersion(chainID, json.RawMessage(`{}`))
		require.NoError(t, g.SaveAs(filepath.Join(home, "config", "genesis.json")))
	}
	writeClientToml := func(t *testing.T, home, chainID string) {
		t.Helper()
		require.NoError(t, os.MkdirAll(filepath.Join(home, "config"), 0o755))
		require.NoError(t, os.WriteFile(filepath.Join(home, "config", "client.toml"),
			[]byte("chain-id = \""+chainID+"\"\n"), 0o600))
	}

	t.Run("flag wins", func(t *testing.T) {
		home := t.TempDir()
		writeClientToml(t, home, "from-client")
		writeGenesis(t, home, "from-genesis")
		id, err := getChainIDFromOpts(mapOpts{flags.FlagChainID: "from-flag", flags.FlagHome: home})
		require.NoError(t, err)
		require.Equal(t, "from-flag", id)
	})
	t.Run("client.toml next", func(t *testing.T) {
		home := t.TempDir()
		writeClientToml(t, home, "from-client")
		writeGenesis(t, home, "from-genesis")
		id, err := getChainIDFromOpts(mapOpts{flags.FlagHome: home})
		require.NoError(t, err)
		require.Equal(t, "from-client", id)
	})
	t.Run("genesis when client.toml is missing or empty", func(t *testing.T) {
		for _, withEmptyClient := range []bool{false, true} {
			home := t.TempDir()
			if withEmptyClient {
				writeClientToml(t, home, "")
			}
			writeGenesis(t, home, "from-genesis")
			id, err := getChainIDFromOpts(mapOpts{flags.FlagHome: home})
			require.NoError(t, err)
			require.Equal(t, "from-genesis", id)
		}
	})
	t.Run("error when nothing is set", func(t *testing.T) {
		_, err := getChainIDFromOpts(mapOpts{flags.FlagHome: t.TempDir()})
		require.Error(t, err)
	})
}
