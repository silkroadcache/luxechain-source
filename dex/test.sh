#!/usr/bin/env bash
# Runs dex/test.js against a throwaway single-validator LuxeChain on spare ports (it can run next to
# a live node). Needs build/luxechaind, Foundry's forge (for the test token) and npm.
#   dex/test.sh
set -euo pipefail

DEX="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DEX/.." && pwd)"
BIN="${BIN:-$ROOT/build/luxechaind}"
CHAIN_ID=luxechain-local-1
TMP="$(mktemp -d)"
H="$TMP/node"
KR=(--keyring-backend test --home "$H")
E18=000000000000000000
trap 'kill "$(cat "$TMP/pid" 2>/dev/null)" 2>/dev/null; sleep 1; rm -rf "$TMP"' EXIT

[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
[ -d "$DEX/node_modules/@uniswap" ] || (cd "$DEX" && npm ci --silent)
[ -f "$DEX/out/TestToken.sol/TestToken.json" ] || (cd "$DEX" && forge build >/dev/null)
t() { python3 "$ROOT/scripts/lib/toml_set.py" "$@"; }

"$BIN" init t --chain-id "$CHAIN_ID" --home "$H" >/dev/null 2>&1
"$BIN" config set client chain-id "$CHAIN_ID" --home "$H" >/dev/null
"$BIN" config set client keyring-backend test --home "$H" >/dev/null
"$BIN" config set client node tcp://127.0.0.1:47657 --home "$H" >/dev/null
for k in validator lp; do "$BIN" keys add "$k" "${KR[@]}" >/dev/null 2>&1; done
"$BIN" genesis add-genesis-account validator "10000000${E18}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account lp "989990000${E18}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account "$("$BIN" keys add rest "${KR[@]}" --output json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["address"])')" "10000${E18}aluxe" --home "$H"
"$BIN" genesis gentx validator "5000000${E18}aluxe" --chain-id "$CHAIN_ID" --gas-prices 10000000000aluxe "${KR[@]}" >/dev/null 2>&1
"$BIN" genesis collect-gentxs --home "$H" >/dev/null 2>&1
KEY="0x$("$BIN" keys unsafe-export-eth-key lp "${KR[@]}" 2>/dev/null)"

C="$H/config/config.toml" A="$H/config/app.toml"
t "$C" rpc laddr '"tcp://127.0.0.1:47657"'; t "$C" p2p laddr '"tcp://127.0.0.1:47656"'
t "$C" "" proxy_app '"tcp://127.0.0.1:47658"'; t "$C" rpc pprof_laddr '"localhost:47060"'
t "$C" consensus timeout_commit '"1s"'
t "$A" api address '"tcp://127.0.0.1:47317"'; t "$A" grpc address '"127.0.0.1:47090"'
t "$A" json-rpc enable true; t "$A" json-rpc address '"127.0.0.1:47545"'; t "$A" json-rpc ws-address '"127.0.0.1:47546"'
t "$A" json-rpc metrics-address '"127.0.0.1:47065"'; t "$A" evm geth-metrics-address '"127.0.0.1:47100"'

"$BIN" start --home "$H" --chain-id "$CHAIN_ID" > "$TMP/node.log" 2>&1 & echo $! > "$TMP/pid"
for _ in $(seq 1 90); do
  h=$(curl -s -m 2 127.0.0.1:47657/status | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0)
  [ "${h:-0}" -ge 3 ] && break; sleep 1
done
[ "${h:-0}" -ge 3 ] || { echo "chain did not start"; tail -5 "$TMP/node.log"; exit 1; }
(cd "$DEX" && RPC=http://127.0.0.1:47545 KEY="$KEY" node test.js)
