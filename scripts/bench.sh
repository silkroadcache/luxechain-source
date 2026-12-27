#!/usr/bin/env bash
# Measures worst-case block execution time on this machine.
# Starts a dedicated single-validator node in .bench (separate from .localnet), with
# CometBFT's Prometheus metrics on, runs tests/evm/block-bench.js against it, then stops it.
# Usage: scripts/bench.sh [--keep]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/build/luxechaind"
HOME_DIR="$ROOT/.bench"
CHAIN_ID="luxechain-bench-1"
KR=(--keyring-backend test --home "$HOME_DIR")
luxe() { echo "${1}000000000000000000"; }

[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
rm -rf "$HOME_DIR"
"$BIN" init node0 --chain-id "$CHAIN_ID" --home "$HOME_DIR" >/dev/null 2>&1
"$BIN" config set client chain-id "$CHAIN_ID" --home "$HOME_DIR" >/dev/null
"$BIN" config set client keyring-backend test --home "$HOME_DIR" >/dev/null
for k in validator treasury; do "$BIN" keys add "$k" "${KR[@]}" >/dev/null 2>&1; done
"$BIN" genesis add-genesis-account validator "$(luxe 10000000)aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account treasury "$(luxe 990000000)aluxe" "${KR[@]}"
"$BIN" genesis gentx validator "$(luxe 5000000)aluxe" --chain-id "$CHAIN_ID" --moniker node0 \
  --gas-prices 10000000000aluxe "${KR[@]}" >/dev/null 2>&1
"$BIN" genesis collect-gentxs --home "$HOME_DIR" >/dev/null 2>&1
"$BIN" genesis validate-genesis --home "$HOME_DIR" >/dev/null

A="$HOME_DIR/config/app.toml"; C="$HOME_DIR/config/config.toml"
sed -i.bak '/^\[api\]/,/^\[/ s/^enable = false/enable = true/' "$A"
sed -i.bak '/^\[json-rpc\]/,/^\[/ s/^enable = false/enable = true/' "$A"
# Blocks 8 s apart: long enough for a full block (1,400+ transfers) to reach the mempool before
# the next proposal. Block execution time doesn't depend on this setting.
sed -i.bak "s/^timeout_commit = .*/timeout_commit = \"${BENCH_TIMEOUT_COMMIT:-8s}\"/" "$C"
sed -i.bak 's/^prometheus = false/prometheus = true/' "$C"
rm -f "$HOME_DIR"/config/*.bak

"$BIN" start --home "$HOME_DIR" >"$HOME_DIR/node.log" 2>&1 &
PID=$!
trap '[ "${1:-}" = "--keep" ] || kill "$PID" 2>/dev/null || true' EXIT

for _ in $(seq 1 60); do
  curl -sf -X POST -H 'content-type: application/json' \
    --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' http://127.0.0.1:8545 >/dev/null && break
  sleep 1
done

# Wait for the first blocks: JSON-RPC answers before there is state to query.
for _ in $(seq 1 60); do
  h=$(curl -sf http://127.0.0.1:26657/status | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0)
  [ "$h" -ge 2 ] && break
  sleep 2
done

cd "$ROOT/tests/evm"
LUXE_HOME="$HOME_DIR" METRICS=http://127.0.0.1:26660/metrics node block-bench.js
