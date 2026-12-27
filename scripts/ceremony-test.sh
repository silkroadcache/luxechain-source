#!/usr/bin/env bash
# Runs a full genesis ceremony with scripts/genesis-coordinator.sh and scripts/validator-join.sh
# for 3 validators on this machine, starts the chain and checks that it produces blocks with all
# 3 validators bonded. Also checks that the scripts refuse a wrong hash and a reused node.
# Usage: scripts/ceremony-test.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export BIN="$ROOT/build/luxechaind"
[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
WORK="$(mktemp -d "${TMPDIR:-/tmp}/luxe-ceremony.XXXXXX")"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*"; exit 1; }
N=3
export CHAIN_ID=luxechain-ceremony-1 KEYRING=test CEREMONY="$WORK/coord"
TOML="$ROOT/scripts/lib/toml_set.py"
port() { echo $(( $2 + 2000 + $1 * 100 )); }   # node i: base + 2000 + i*100, clear of testnet.sh

echo "Ceremony test in $WORK"
"$ROOT/scripts/genesis-coordinator.sh" init >/dev/null
for i in $(seq 0 $((N-1))); do
  LUXE_HOME="$WORK/v$i" "$ROOT/scripts/validator-join.sh" init "operator$i" >/dev/null 2>&1
  addr=$("$BIN" keys show validator -a --keyring-backend test --home "$WORK/v$i")
  "$ROOT/scripts/genesis-coordinator.sh" add-account "$addr" 10000000 >/dev/null
done
pass "3 operators created keys and were added to the ceremony"

if LUXE_HOME="$WORK/v0" "$ROOT/scripts/validator-join.sh" init again >/dev/null 2>&1; then
  fail "init overwrote an existing validator key"
fi
pass "init refuses to overwrite an existing validator key"

"$BIN" keys add treasury --keyring-backend test --home "$WORK/treasury" >/dev/null 2>&1
treasury=$("$BIN" keys show treasury -a --keyring-backend test --home "$WORK/treasury")
"$ROOT/scripts/genesis-coordinator.sh" pregenesis "$treasury" >/dev/null
PRE="$CEREMONY/pre-genesis.json"; PRE_SHA="$(cat "$PRE.sha256")"
pass "pre-genesis written"

if LUXE_HOME="$WORK/v0" "$ROOT/scripts/validator-join.sh" gentx "$PRE" "0000" 5000000 127.0.0.1 >/dev/null 2>&1; then
  fail "gentx accepted a wrong pre-genesis hash"
fi
pass "gentx refuses a wrong pre-genesis hash"

mkdir -p "$WORK/gentxs"
for i in $(seq 0 $((N-1))); do
  LUXE_HOME="$WORK/v$i" P2P_PORT="$(port "$i" 26656)" \
    "$ROOT/scripts/validator-join.sh" gentx "$PRE" "$PRE_SHA" 5000000 127.0.0.1 >/dev/null
  cp "$WORK/v$i"/gentx-*.json "$WORK/gentxs/"
done
"$ROOT/scripts/genesis-coordinator.sh" collect "$WORK/gentxs" >"$WORK/collect.out" 2>&1 || { cat "$WORK/collect.out"; fail "collect"; }
grep -q "Supply check: 1,000,000,000 LUXE. Validators: 3." "$WORK/collect.out" || fail "collect output"
pass "collect: supply exactly 1,000,000,000 LUXE, 3 validators"
GEN="$CEREMONY/genesis.json"; GEN_SHA="$(cat "$GEN.sha256")"

for i in $(seq 0 $((N-1))); do
  LUXE_HOME="$WORK/v$i" "$ROOT/scripts/validator-join.sh" finalize "$GEN" "$GEN_SHA" "$CEREMONY/peers.txt" >"$WORK/finalize$i.log" 2>&1 \
    || { cat "$WORK/finalize$i.log"; fail "finalize on validator $i"; }
done
pass "all 3 validators installed the final genesis and passed doctor"

# Local-only ports so 3 nodes fit on one machine (real servers keep the defaults).
for i in $(seq 0 $((N-1))); do
  C="$WORK/v$i/config/config.toml"; A="$WORK/v$i/config/app.toml"
  python3 "$TOML" "$C" "" proxy_app "\"tcp://127.0.0.1:$(port "$i" 26658)\""
  python3 "$TOML" "$C" rpc laddr "\"tcp://127.0.0.1:$(port "$i" 26657)\""
  python3 "$TOML" "$C" rpc pprof_laddr "\"localhost:$(port "$i" 6060)\""
  python3 "$TOML" "$C" p2p laddr "\"tcp://127.0.0.1:$(port "$i" 26656)\""
  python3 "$TOML" "$C" p2p allow_duplicate_ip true
  python3 "$TOML" "$C" p2p addr_book_strict false
  python3 "$TOML" "$C" consensus timeout_commit "\"1s\""
  python3 "$TOML" "$A" api address "\"tcp://127.0.0.1:$(port "$i" 1317)\""
  python3 "$TOML" "$A" grpc address "\"127.0.0.1:$(port "$i" 9090)\""
  python3 "$TOML" "$A" evm geth-metrics-address "\"127.0.0.1:$(port "$i" 8100)\""
  python3 "$TOML" "$A" json-rpc address "\"127.0.0.1:$(port "$i" 8545)\""
  python3 "$TOML" "$A" json-rpc ws-address "\"127.0.0.1:$(port "$i" 8546)\""
  python3 "$TOML" "$A" json-rpc metrics-address "\"127.0.0.1:$(port "$i" 6065)\""
  "$BIN" start --home "$WORK/v$i" >"$WORK/node$i.log" 2>&1 &
  PIDS+=($!)
done

RPC="http://127.0.0.1:$(port 0 26657)"
height=0
for _ in $(seq 1 60); do
  height=$(curl -s "$RPC/status" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0)
  [ "$height" -ge 5 ] && break
  sleep 1
done
if [ "$height" -lt 5 ]; then tail -20 "$WORK/node0.log"; fail "chain stuck at height $height"; fi
pass "chain produced $height blocks"

signers=$(curl -s "$RPC/validators" | python3 -c 'import sys,json;print(len(json.load(sys.stdin)["result"]["validators"]))')
[ "$signers" = 3 ] || fail "active set has $signers validators"
pass "3 validators in the active set"
if grep -qi panic "$WORK"/node*.log; then fail "panic in node logs"; fi
pass "no panics"
echo "Ceremony test passed."
