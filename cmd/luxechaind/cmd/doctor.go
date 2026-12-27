package cmd

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/viper"

	sdkmath "cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/client/flags"

	"luxechain/config"
)

// luxechaind doctor: checks a node's configuration for settings that are unsafe on a public
// network, before the node goes live. It only reads files; it changes nothing.

type doctorLevel int

const (
	doctorPass doctorLevel = iota
	doctorWarn
	doctorFail
)

func (l doctorLevel) String() string {
	return [...]string{"PASS", "WARN", "FAIL"}[l]
}

type doctorFinding struct {
	Level   doctorLevel
	Check   string
	Message string
}

// DoctorCmd returns the `luxechaind doctor` command.
func DoctorCmd(defaultNodeHome string) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "doctor",
		Short: "Check this node's configuration for unsafe settings before going live",
		Long: `Reads app.toml, config.toml, client.toml, genesis.json and the key files in --home and
reports settings that are unsafe on a public network: exposed or unlocked JSON-RPC, a missing
minimum gas price, the wrong EVM chain ID, a genesis that allows inflation, readable private keys,
and so on. Exits with an error if any check FAILs. Nothing is changed.`,
		Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			home, err := cmd.Flags().GetString(flags.FlagHome)
			if err != nil {
				return err
			}
			findings := runDoctor(home)
			fails := printDoctor(cmd.OutOrStdout(), home, findings)
			if fails > 0 {
				return fmt.Errorf("%d check(s) failed", fails)
			}
			return nil
		},
	}
	cmd.Flags().String(flags.FlagHome, defaultNodeHome, "The node's home directory")
	return cmd
}

func printDoctor(w io.Writer, home string, findings []doctorFinding) (fails int) {
	_, _ = fmt.Fprintf(w, "Checking %s\n", home)
	counts := map[doctorLevel]int{}
	for _, f := range findings {
		counts[f.Level]++
		_, _ = fmt.Fprintf(w, "%s  %-24s %s\n", f.Level, f.Check, f.Message)
	}
	_, _ = fmt.Fprintf(w, "\n%d passed, %d warnings, %d failed\n", counts[doctorPass], counts[doctorWarn], counts[doctorFail])
	return counts[doctorFail]
}

func readTOML(path string) (*viper.Viper, error) {
	v := viper.New()
	v.SetConfigFile(path)
	v.SetConfigType("toml")
	return v, v.ReadInConfig()
}

// isLoopback reports whether a listen address ("host:port", "tcp://host:port") only accepts
// connections from this machine.
func isLoopback(addr string) bool {
	if u, err := url.Parse(addr); err == nil && u.Host != "" {
		addr = u.Host
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		host = addr
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// listValue reads a setting written either as a TOML array or as a comma-separated string.
func listValue(v *viper.Viper, key string) []string {
	var out []string
	for _, item := range v.GetStringSlice(key) {
		for _, part := range strings.Split(item, ",") {
			if p := strings.TrimSpace(part); p != "" {
				out = append(out, p)
			}
		}
	}
	return out
}

func runDoctor(home string) []doctorFinding {
	var fs []doctorFinding
	add := func(l doctorLevel, check, format string, args ...any) {
		fs = append(fs, doctorFinding{l, check, fmt.Sprintf(format, args...)})
	}
	cfgDir := filepath.Join(home, "config")

	// --- genesis.json ---
	genesisChainID := ""
	if bz, err := os.ReadFile(filepath.Join(cfgDir, "genesis.json")); err != nil {
		add(doctorFail, "genesis", "can't read genesis.json: %v", err)
	} else {
		var g struct {
			ChainID  string `json:"chain_id"`
			AppState struct {
				Mint struct {
					Params struct {
						MintDenom    string `json:"mint_denom"`
						InflationMax string `json:"inflation_max"`
						InflationMin string `json:"inflation_min"`
					} `json:"params"`
				} `json:"mint"`
				EVM struct {
					Params struct {
						EvmDenom string `json:"evm_denom"`
					} `json:"params"`
				} `json:"evm"`
			} `json:"app_state"`
		}
		if err := json.Unmarshal(bz, &g); err != nil {
			add(doctorFail, "genesis", "genesis.json isn't valid JSON: %v", err)
		} else {
			genesisChainID = g.ChainID
			add(doctorPass, "genesis", "chain ID %s", g.ChainID)
			mp := g.AppState.Mint.Params
			inflating := false
			for _, s := range []string{mp.InflationMax, mp.InflationMin} {
				d, err := sdkmath.LegacyNewDecFromStr(s)
				if err != nil || d.IsPositive() {
					inflating = true
				}
			}
			if inflating {
				add(doctorFail, "genesis fixed supply", "mint allows inflation (min %s, max %s); LuxeChain's supply is fixed, and the chain refuses blocks that exceed 1B LUXE", mp.InflationMin, mp.InflationMax)
			} else {
				add(doctorPass, "genesis fixed supply", "inflation 0")
			}
			if d := g.AppState.EVM.Params.EvmDenom; d != config.LuxeDenom {
				add(doctorFail, "genesis EVM denom", "evm_denom is %q, expected %q", d, config.LuxeDenom)
			}
		}
	}

	// --- app.toml ---
	if app, err := readTOML(filepath.Join(cfgDir, "app.toml")); err != nil {
		add(doctorFail, "app.toml", "can't read app.toml: %v", err)
	} else {
		if strings.TrimSpace(app.GetString("minimum-gas-prices")) == "" {
			add(doctorFail, "minimum gas price", "minimum-gas-prices is empty; set it (e.g. \"0%s\") or the node won't start", config.LuxeDenom)
		} else {
			add(doctorPass, "minimum gas price", "%s", app.GetString("minimum-gas-prices"))
		}

		if want := config.ExpectedEVMChainID(genesisChainID); app.GetUint64("evm.evm-chain-id") != want {
			add(doctorFail, "EVM chain ID", "evm.evm-chain-id is %d, expected %d for chain %q; wallets would sign for the wrong chain", app.GetUint64("evm.evm-chain-id"), want, genesisChainID)
		} else {
			add(doctorPass, "EVM chain ID", "%d", want)
		}

		if app.GetBool("json-rpc.enable") {
			exposed := !isLoopback(app.GetString("json-rpc.address")) || !isLoopback(app.GetString("json-rpc.ws-address"))
			if app.GetBool("json-rpc.allow-insecure-unlock") {
				add(doctorFail, "JSON-RPC unlock", "allow-insecure-unlock is true: anyone who can reach JSON-RPC could use unlocked accounts")
			}
			var risky []string
			for _, ns := range listValue(app, "json-rpc.api") {
				if ns == "personal" || ns == "debug" || ns == "admin" || ns == "miner" {
					risky = append(risky, ns)
				}
			}
			switch {
			case len(risky) > 0 && exposed:
				add(doctorFail, "JSON-RPC namespaces", "%s enabled on a public address; these are for local debugging only", strings.Join(risky, ", "))
			case len(risky) > 0:
				add(doctorWarn, "JSON-RPC namespaces", "%s enabled (local only); turn off before exposing JSON-RPC", strings.Join(risky, ", "))
			}
			if exposed {
				add(doctorWarn, "JSON-RPC exposure", "listening on %s / %s; on a validator keep it on 127.0.0.1, on a public RPC node put a rate-limiting proxy in front",
					app.GetString("json-rpc.address"), app.GetString("json-rpc.ws-address"))
			} else {
				add(doctorPass, "JSON-RPC exposure", "local only")
			}
		} else {
			add(doctorPass, "JSON-RPC exposure", "disabled")
		}

		if app.GetBool("api.enable") {
			if app.GetBool("api.enabled-unsafe-cors") {
				add(doctorWarn, "REST API CORS", "enabled-unsafe-cors is true: any website can call this node's REST API from a visitor's browser")
			}
			if !isLoopback(app.GetString("api.address")) {
				add(doctorWarn, "REST API exposure", "listening on %s; keep validators' APIs private", app.GetString("api.address"))
			}
		}
		if app.GetBool("grpc.enable") && !isLoopback(app.GetString("grpc.address")) {
			add(doctorWarn, "gRPC exposure", "listening on %s; keep validators' gRPC private", app.GetString("grpc.address"))
		}
	}

	// --- config.toml (CometBFT) ---
	if cmt, err := readTOML(filepath.Join(cfgDir, "config.toml")); err != nil {
		add(doctorFail, "config.toml", "can't read config.toml: %v", err)
	} else {
		if laddr := cmt.GetString("rpc.laddr"); !isLoopback(laddr) {
			add(doctorWarn, "CometBFT RPC exposure", "rpc.laddr is %s; keep validators' RPC private (sentries can expose theirs)", laddr)
		} else {
			add(doctorPass, "CometBFT RPC exposure", "local only")
		}
		for _, o := range listValue(cmt, "rpc.cors_allowed_origins") {
			if o == "*" {
				add(doctorWarn, "CometBFT RPC CORS", "cors_allowed_origins contains \"*\"")
			}
		}
		if cmt.GetInt64("consensus.double_sign_check_height") == 0 {
			add(doctorWarn, "double-sign protection", "consensus.double_sign_check_height is 0; on a validator consider 10, so a second copy of the node refuses to start instead of double-signing (cost: a restart waits ~10 blocks)")
		} else {
			add(doctorPass, "double-sign protection", "checks %d blocks", cmt.GetInt64("consensus.double_sign_check_height"))
		}
	}

	// --- mempool: app.toml and config.toml must agree, or the node refuses to start ---
	app, errApp := readTOML(filepath.Join(cfgDir, "app.toml"))
	cmt, errCmt := readTOML(filepath.Join(cfgDir, "config.toml"))
	if errApp == nil && errCmt == nil {
		maxTxs := -1 // the SDK's default when the key is missing
		if app.IsSet("mempool.max-txs") {
			maxTxs = app.GetInt("mempool.max-txs")
		}
		appSide, cometApp := maxTxs >= 0, cmt.GetString("mempool.type") == "app"
		switch {
		case appSide && cometApp:
			add(doctorPass, "mempool", "app-side EVM mempool (Krakatoa)")
		case !appSide && !cometApp:
			add(doctorWarn, "mempool", "app-side EVM mempool is off: Ethereum transactions that arrive out of nonce order are rejected; LuxeChain's default is mempool.type = \"app\" (config.toml) with mempool.max-txs = 0 (app.toml)")
		default:
			add(doctorFail, "mempool", "config.toml mempool.type is %q but app.toml mempool.max-txs is %d; the node refuses to start unless both are set (type \"app\" with max-txs >= 0) or neither (another type with max-txs -1)", cmt.GetString("mempool.type"), maxTxs)
		}
	}

	// --- client.toml ---
	if cl, err := readTOML(filepath.Join(cfgDir, "client.toml")); err == nil {
		if id := cl.GetString("chain-id"); id != "" && genesisChainID != "" && id != genesisChainID {
			add(doctorFail, "client chain ID", "client.toml chain-id %q doesn't match genesis %q; CLI transactions would be rejected", id, genesisChainID)
		}
		if cl.GetString("keyring-backend") == "test" {
			add(doctorWarn, "keyring", "keyring-backend is \"test\": keys are stored unencrypted; use \"os\" or \"file\" for real funds")
		} else {
			add(doctorPass, "keyring", "%s", cl.GetString("keyring-backend"))
		}
	}

	// --- key files ---
	for _, name := range []string{"priv_validator_key.json", "node_key.json"} {
		p := filepath.Join(cfgDir, name)
		info, err := os.Stat(p)
		if err != nil {
			continue // not every node has a validator key
		}
		if info.Mode().Perm()&0o077 != 0 {
			add(doctorFail, "key permissions", "%s is readable by other users (mode %o); run: chmod 600 %s", name, info.Mode().Perm(), p)
		} else {
			add(doctorPass, "key permissions", "%s is private", name)
		}
	}

	return fs
}
