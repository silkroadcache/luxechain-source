#!/usr/bin/env bash
# Regression test: Ethereum transactions must still be included after a node restart.
#
# Starts a throwaway single-validator chain on spare ports (it can run next to a live node),
# sends an Ethereum transfer, restarts the node twice and sends one after each restart.
# Every transfer must be mined. Needs Node.js and faucet/node_modules (cd faucet && npm ci).
#
# Usage: scripts/restart-evm-tx-test.sh     (BIN=path/to/luxechaind to test another binary)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${BIN:-$ROOT/build/luxechaind}"
CHAIN_ID=luxechain-local-1
TMP="$(mktemp -d)"
H="$TMP/node"
KR=(--keyring-backend test --home "$H")
E18=000000000000000000
PIDFILE="$TMP/pid"
trap '[ -n "${LOG_OUT:-}" ] && cp "$TMP/node.log" "$LOG_OUT"; kill "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null || true; sleep 1; rm -rf "$TMP"' EXIT

[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
[ -d "$ROOT/faucet/node_modules/ethers" ] || { echo "Run: cd faucet && npm ci"; exit 1; }
t() { python3 "$ROOT/scripts/lib/toml_set.py" "$@"; }

"$BIN" init t --chain-id "$CHAIN_ID" --home "$H" >/dev/null 2>&1
"$BIN" config set client chain-id "$CHAIN_ID" --home "$H" >/dev/null
"$BIN" config set client keyring-backend test --home "$H" >/dev/null
"$BIN" config set client node tcp://127.0.0.1:46657 --home "$H" >/dev/null
for k in validator sender; do "$BIN" keys add "$k" "${KR[@]}" >/dev/null 2>&1; done
"$BIN" genesis add-genesis-account validator "10000000${E18}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account sender "1000${E18}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account "$("$BIN" keys add treasury "${KR[@]}" --output json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["address"])')" "989999000${E18}aluxe" --home "$H"
"$BIN" genesis gentx validator "5000000${E18}aluxe" --chain-id "$CHAIN_ID" --gas-prices 10000000000aluxe "${KR[@]}" >/dev/null 2>&1
"$BIN" genesis collect-gentxs --home "$H" >/dev/null 2>&1
"$BIN" keys unsafe-export-eth-key sender "${KR[@]}" > "$TMP/sender.key" 2>/dev/null

C="$H/config/config.toml" A="$H/config/app.toml"
t "$C" rpc laddr '"tcp://127.0.0.1:46657"'; t "$C" p2p laddr '"tcp://127.0.0.1:46656"'
t "$C" "" proxy_app '"tcp://127.0.0.1:46658"'; t "$C" rpc pprof_laddr '"localhost:46060"'
t "$C" consensus timeout_commit '"1s"'
t "$A" api address '"tcp://127.0.0.1:41317"'; t "$A" grpc address '"127.0.0.1:49090"'
t "$A" json-rpc enable true; t "$A" json-rpc address '"127.0.0.1:48545"'; t "$A" json-rpc ws-address '"127.0.0.1:48546"'
t "$A" json-rpc metrics-address '"127.0.0.1:46065"'; t "$A" evm geth-metrics-address '"127.0.0.1:48100"'

cat > "$TMP/send.mjs" <<EOF
import { ethers } from "$ROOT/faucet/node_modules/ethers/lib.esm/index.js";
import fs from "fs";
const p = new ethers.JsonRpcProvider("http://127.0.0.1:48545", undefined, { staticNetwork: true });
const w = new ethers.Wallet(fs.readFileSync("$TMP/sender.key", "utf8").trim(), p);
const tx = await w.sendTransaction({ to: process.argv[2], value: 1n });
const r = await Promise.race([tx.wait(), new Promise((res) => setTimeout(() => res(null), 20000))]);
console.log(r ? "mined" : "NOT mined");
process.exit(0);
EOF

height() { curl -s -m 2 127.0.0.1:46657/status | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null; }
start() { # starts the node and waits for two new blocks
  "$BIN" start --home "$H" --chain-id "$CHAIN_ID" >> "$TMP/node.log" 2>&1 & echo $! > "$PIDFILE"
  local h0="" h
  for _ in $(seq 1 90); do
    h=$(height || true)
    if [ -n "$h" ]; then [ -z "$h0" ] && h0=$h; [ "$h" -ge $((h0 + 2)) ] && return 0; fi
    sleep 1
  done
  echo "node did not start producing blocks"; tail -5 "$TMP/node.log"; exit 1
}
stop() { kill "$(cat "$PIDFILE")"; while kill -0 "$(cat "$PIDFILE")" 2>/dev/null; do sleep 0.5; done; }

fail=0
check() { # label, recipient
  local r; r=$(node "$TMP/send.mjs" "$2")
  local verdict=PASS
  if [ "$r" != mined ]; then verdict=FAIL; fail=1; fi
  printf '  %-4s %-34s %s\n' "$verdict" "$1" "$r"
}

echo "Ethereum transfers across node restarts:"
start; check "before any restart" 0x00000000000000000000000000000000000000a1; stop
start; check "after the first restart" 0x00000000000000000000000000000000000000a2; stop
start; check "after the second restart" 0x00000000000000000000000000000000000000a3; stop
if [ $fail = 0 ]; then echo "Restart test passed."; else echo "Restart test FAILED."; exit 1; fi
