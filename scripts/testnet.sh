#!/usr/bin/env bash
# Creates a 4-validator LuxeChain testnet on this machine. Each validator is a separate
# node process with its own keys, data and ports, connected over real P2P networking:
# the same steps you'd run across 4 servers, just on 127.0.0.1.
#
# Usage: scripts/testnet.sh [--reset] [N]   (N defaults to 4)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/build/luxechaind"
NET="$ROOT/.testnet"
CHAIN_ID="luxechain-testnet-1"
RESET=0; N=4
for a in "$@"; do case "$a" in --reset) RESET=1;; *) N="$a";; esac; done

# Supply: N validators x 10M LUXE, the rest to the treasury. Total 1,000,000,000 LUXE.
# Amounts are in aluxe (18 decimals), too large for shell arithmetic, so built as strings.
E18=000000000000000000
VAL_FUNDS="10000000${E18}"
SELF_STAKE="5000000${E18}"
TREASURY_FUNDS="$(( 1000000000 - 10000000 * N ))${E18}"

[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
if [ -d "$NET" ]; then
  [ "$RESET" = 1 ] || { echo "$NET exists. Use --reset to recreate."; exit 1; }
  "$ROOT/scripts/testnet-stop.sh" >/dev/null 2>&1 || true
  rm -rf "$NET"
fi
mkdir -p "$NET"

home() { echo "$NET/node$1"; }
# lc NODE ARGS...: run luxechaind against node NODE's home with the test keyring.
lc()   { local i=$1; shift; "$BIN" "$@" --keyring-backend test --home "$(home "$i")"; }
port() { echo $(( $2 + $1 * 100 )); }   # node i gets base + i*100

# Edits a TOML key inside a given [section] ("" = top level).
toml_set() {
  python3 - "$@" <<'PY'
import re, sys
path, section, key, value = sys.argv[1:5]
lines = open(path).read().split("\n"); cur = ""; done = False
for i, l in enumerate(lines):
    m = re.match(r"^\[([^\]]+)\]\s*$", l)
    if m: cur = m.group(1); continue
    if cur == section and re.match(rf"^{re.escape(key)}\s*=", l):
        lines[i] = f"{key} = {value}"; done = True; break
if not done: sys.exit(f"{key} not found in [{section}] of {path}")
open(path, "w").write("\n".join(lines))
PY
}

echo "Creating $N validators..."
for i in $(seq 0 $((N-1))); do
  "$BIN" init "validator$i" --chain-id "$CHAIN_ID" --home "$(home "$i")" >/dev/null 2>&1
  "$BIN" config set client chain-id "$CHAIN_ID" --home "$(home "$i")" >/dev/null
  lc "$i" keys add "val$i" >/dev/null 2>&1
done
lc 0 keys add treasury >/dev/null 2>&1

# Genesis accounts, assembled on node0.
G0="$(home 0)/config/genesis.json"
for i in $(seq 0 $((N-1))); do
  addr=$(lc "$i" keys show "val$i" -a)
  "$BIN" genesis add-genesis-account "$addr" "${VAL_FUNDS}aluxe" --home "$(home 0)"
done
lc 0 genesis add-genesis-account treasury "${TREASURY_FUNDS}aluxe"

# Each validator signs its own genesis transaction (gentx) with its own key.
mkdir -p "$(home 0)/config/gentx"
for i in $(seq 0 $((N-1))); do
  [ "$i" = 0 ] || cp "$G0" "$(home "$i")/config/genesis.json"
  lc "$i" genesis gentx "val$i" "${SELF_STAKE}aluxe" --chain-id "$CHAIN_ID" --moniker "validator$i" \
    --commission-rate 0.05 --commission-max-rate 0.20 --commission-max-change-rate 0.01 --gas-prices 10000000000aluxe \
    --output-document "$(home 0)/config/gentx/gentx-val$i.json" >/dev/null 2>&1
done
"$BIN" genesis collect-gentxs --home "$(home 0)" >/dev/null 2>&1

python3 - "$G0" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p)); s = g["app_state"]
s["gov"]["params"]["voting_period"] = "120s"
s["gov"]["params"]["expedited_voting_period"] = "60s"
# Testnet-speed downtime detection: a validator missing more than half of the last
# 20 blocks is jailed for 60s and loses 0.01% of its stake.
sl = s["slashing"]["params"]
sl["signed_blocks_window"] = "20"
sl["min_signed_per_window"] = "0.500000000000000000"
sl["downtime_jail_duration"] = "60s"
sl["slash_fraction_downtime"] = "0.000100000000000000"
json.dump(g, open(p, "w"), indent=2)
PY
"$BIN" genesis validate-genesis --home "$(home 0)" >/dev/null

# Same final genesis everywhere.
for i in $(seq 1 $((N-1))); do cp "$G0" "$(home "$i")/config/genesis.json"; done

# Ports and peering.
for i in $(seq 0 $((N-1))); do
  C="$(home "$i")/config/config.toml"; A="$(home "$i")/config/app.toml"
  toml_set "$C" "" proxy_app "\"tcp://127.0.0.1:$(port "$i" 26658)\""
  toml_set "$C" "rpc" laddr "\"tcp://127.0.0.1:$(port "$i" 26657)\""
  toml_set "$C" "rpc" pprof_laddr "\"localhost:$(port "$i" 6060)\""
  toml_set "$C" "p2p" laddr "\"tcp://127.0.0.1:$(port "$i" 26656)\""
  toml_set "$C" "p2p" allow_duplicate_ip "true"
  toml_set "$C" "p2p" addr_book_strict "false"
  toml_set "$C" "consensus" timeout_commit "\"2s\""
  toml_set "$A" "" minimum-gas-prices "\"0aluxe\""
  toml_set "$A" "evm" evm-chain-id "58930"   # testnet ID, so testnet transactions can't be replayed on mainnet
  toml_set "$A" "api" enable "true"
  toml_set "$A" "api" address "\"tcp://127.0.0.1:$(port "$i" 1317)\""
  toml_set "$A" "grpc" address "\"127.0.0.1:$(port "$i" 9090)\""
  toml_set "$A" "evm" geth-metrics-address "\"127.0.0.1:$(port "$i" 8100)\""
  toml_set "$A" "json-rpc" enable "true"
  toml_set "$A" "json-rpc" address "\"127.0.0.1:$(port "$i" 8545)\""
  toml_set "$A" "json-rpc" ws-address "\"127.0.0.1:$(port "$i" 8546)\""
  toml_set "$A" "json-rpc" metrics-address "\"127.0.0.1:$(port "$i" 6065)\""
done
for i in $(seq 0 $((N-1))); do
  peers=""
  for j in $(seq 0 $((N-1))); do
    [ "$i" = "$j" ] && continue
    id=$("$BIN" comet show-node-id --home "$(home "$j")")
    peers="${peers:+$peers,}$id@127.0.0.1:$(port "$j" 26656)"
  done
  toml_set "$(home "$i")/config/config.toml" "p2p" persistent_peers "\"$peers\""
done

echo "$N" > "$NET/size"
echo "LuxeChain testnet created: $N validators, chain ID $CHAIN_ID"
for i in $(seq 0 $((N-1))); do
  echo "  validator$i  rpc :$(port "$i" 26657)  api :$(port "$i" 1317)  eth-rpc :$(port "$i" 8545)  p2p :$(port "$i" 26656)"
done
echo "Start it with: scripts/testnet-start.sh"
