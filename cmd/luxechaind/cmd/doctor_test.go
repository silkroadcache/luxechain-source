package cmd

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

const doctorGenesis = `{"chain_id":"luxechain-1","app_state":{"mint":{"params":{"mint_denom":"aluxe","inflation_max":"0.000000000000000000","inflation_min":"0.000000000000000000"}},"evm":{"params":{"evm_denom":"aluxe"}}}}`

const doctorAppSafe = `
minimum-gas-prices = "0aluxe"
[api]
enable = false
address = "tcp://localhost:1317"
[grpc]
enable = true
address = "localhost:9090"
[evm]
evm-chain-id = 5893
[json-rpc]
enable = true
address = "127.0.0.1:8545"
ws-address = "127.0.0.1:8546"
api = "eth,net,web3"
allow-insecure-unlock = false
[mempool]
max-txs = 0
`

const doctorCmtSafe = `
[rpc]
laddr = "tcp://127.0.0.1:26657"
cors_allowed_origins = []
[consensus]
double_sign_check_height = 10
[mempool]
type = "app"
`

func writeDoctorHome(t *testing.T, genesis, app, cmt, client string, keyMode os.FileMode) string {
	t.Helper()
	home := t.TempDir()
	dir := filepath.Join(home, "config")
	require.NoError(t, os.MkdirAll(dir, 0o700))
	for name, body := range map[string]string{"genesis.json": genesis, "app.toml": app, "config.toml": cmt, "client.toml": client} {
		require.NoError(t, os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600))
	}
	key := filepath.Join(dir, "priv_validator_key.json")
	require.NoError(t, os.WriteFile(key, []byte("{}"), 0o600))
	require.NoError(t, os.Chmod(key, keyMode))
	return home
}

func levels(fs []doctorFinding) map[string]doctorLevel {
	out := map[string]doctorLevel{}
	for _, f := range fs {
		if f.Level > out[f.Check] {
			out[f.Check] = f.Level
		}
	}
	return out
}

func TestDoctorSafeConfig(t *testing.T) {
	home := writeDoctorHome(t, doctorGenesis, doctorAppSafe, doctorCmtSafe,
		`chain-id = "luxechain-1"`+"\n"+`keyring-backend = "os"`, 0o600)
	for _, f := range runDoctor(home) {
		require.Equal(t, doctorPass, f.Level, "%s: %s", f.Check, f.Message)
	}
}

func TestDoctorUnsafeConfig(t *testing.T) {
	genesis := strings.Replace(doctorGenesis, `"inflation_max":"0.000000000000000000"`, `"inflation_max":"0.200000000000000000"`, 1)
	app := strings.NewReplacer(
		`minimum-gas-prices = "0aluxe"`, `minimum-gas-prices = ""`,
		`evm-chain-id = 5893`, `evm-chain-id = 262144`,
		`address = "127.0.0.1:8545"`, `address = "0.0.0.0:8545"`,
		`api = "eth,net,web3"`, `api = "eth,net,web3,personal,debug"`,
		`allow-insecure-unlock = false`, `allow-insecure-unlock = true`,
	).Replace(doctorAppSafe)
	cmt := strings.NewReplacer(
		`laddr = "tcp://127.0.0.1:26657"`, `laddr = "tcp://0.0.0.0:26657"`,
		`double_sign_check_height = 10`, `double_sign_check_height = 0`,
		`type = "app"`, `type = "flood"`, // with max-txs = 0 in app.toml: the node wouldn't start
	).Replace(doctorCmtSafe)
	home := writeDoctorHome(t, genesis, app, cmt, `chain-id = "other-1"`+"\n"+`keyring-backend = "test"`, 0o644)

	got := levels(runDoctor(home))
	for check, want := range map[string]doctorLevel{
		"genesis fixed supply":   doctorFail,
		"minimum gas price":      doctorFail,
		"EVM chain ID":           doctorFail,
		"JSON-RPC unlock":        doctorFail,
		"JSON-RPC namespaces":    doctorFail,
		"JSON-RPC exposure":      doctorWarn,
		"CometBFT RPC exposure":  doctorWarn,
		"double-sign protection": doctorWarn,
		"client chain ID":        doctorFail,
		"keyring":                doctorWarn,
		"key permissions":        doctorFail,
		"mempool":                doctorFail,
	} {
		require.Equal(t, want, got[check], check)
	}
}

// Both mempool settings off is a valid configuration, just not LuxeChain's default.
func TestDoctorMempoolOff(t *testing.T) {
	app := strings.Replace(doctorAppSafe, "max-txs = 0", "max-txs = -1", 1)
	cmt := strings.Replace(doctorCmtSafe, `type = "app"`, `type = "flood"`, 1)
	home := writeDoctorHome(t, doctorGenesis, app, cmt, `chain-id = "luxechain-1"`+"\n"+`keyring-backend = "os"`, 0o600)
	require.Equal(t, doctorWarn, levels(runDoctor(home))["mempool"])
}

func TestDoctorMissingHome(t *testing.T) {
	got := levels(runDoctor(filepath.Join(t.TempDir(), "nope")))
	require.Equal(t, doctorFail, got["genesis"])
	require.Equal(t, doctorFail, got["app.toml"])
}

func TestIsLoopback(t *testing.T) {
	for _, a := range []string{"127.0.0.1:8545", "localhost:9090", "tcp://localhost:1317", "tcp://127.0.0.1:26657", "[::1]:8545"} {
		require.True(t, isLoopback(a), a)
	}
	for _, a := range []string{"0.0.0.0:8545", "tcp://0.0.0.0:26657", "10.0.0.5:8545", ":8545"} {
		require.False(t, isLoopback(a), a)
	}
}

// Testnets must use their own EVM chain ID so a testnet transaction can't be replayed on mainnet.
func TestDoctorTestnetEVMChainID(t *testing.T) {
	genesis := strings.Replace(doctorGenesis, `"chain_id":"luxechain-1"`, `"chain_id":"luxechain-testnet-1"`, 1)
	client := `chain-id = "luxechain-testnet-1"` + "\n" + `keyring-backend = "os"`

	// The mainnet ID on a testnet is refused.
	home := writeDoctorHome(t, genesis, doctorAppSafe, doctorCmtSafe, client, 0o600)
	require.Equal(t, doctorFail, levels(runDoctor(home))["EVM chain ID"])

	// The testnet ID passes.
	app := strings.Replace(doctorAppSafe, `evm-chain-id = 5893`, `evm-chain-id = 58930`, 1)
	home = writeDoctorHome(t, genesis, app, doctorCmtSafe, client, 0o600)
	require.Equal(t, doctorPass, levels(runDoctor(home))["EVM chain ID"])

	// And the testnet ID on mainnet is refused.
	home = writeDoctorHome(t, doctorGenesis, app, doctorCmtSafe, `chain-id = "luxechain-1"`+"\n"+`keyring-backend = "os"`, 0o600)
	require.Equal(t, doctorFail, levels(runDoctor(home))["EVM chain ID"])
}
