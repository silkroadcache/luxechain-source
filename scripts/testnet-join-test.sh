#!/usr/bin/env bash
# Tests scripts/testnet-join.sh the way an outside operator uses it: a throwaway chain is already
# running, a second node joins it, syncs, gets test LUXE and becomes a validator. Also checks that
# the script refuses a tampered genesis, an overwrite of existing keys, and an unfunded account.
# Own ports and a temp folder, so it can run next to a live node. Takes about a minute.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${BIN:-$ROOT/build/luxechaind}"
export BIN CHAIN_ID=luxechain-testnet-9 KEYRING=test
TMP="$(mktemp -d)"
F="$TMP/founder"; J="$TMP/joiner"
E18=000000000000000000
cleanup() {
  local p
  for p in "$TMP"/*.pid; do kill "$(cat "$p" 2>/dev/null)" 2>/dev/null || true; done
  sleep 1; rm -rf "$TMP"
}
trap cleanup EXIT
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; grep -hE "ERR|panic" "$TMP"/*.log 2>/dev/null | tail -8 || true; exit 1; }
KR=(--keyring-backend test --home "$F")

# ports HOME OFFSET: moves every listener so nothing clashes.
ports() {
  local c="$1/config/config.toml" a="$1/config/app.toml" o="$2"
  sed -i.bak -e "s#tcp://127.0.0.1:26657#tcp://127.0.0.1:$((26657 + o))#" -e "s#tcp://0.0.0.0:26656#tcp://127.0.0.1:$((26656 + o))#" \
    -e "s#localhost:6060#localhost:$((6060 + o))#" -e 's#^timeout_commit = .*#timeout_commit = "1s"#' \
    -e 's#^addr_book_strict = .*#addr_book_strict = false#' "$c"
  sed -i.bak -e "s#127.0.0.1:8100#127.0.0.1:$((8100 + o))#" -e "s#localhost:9090#127.0.0.1:$((9090 + o))#" \
    -e "s#tcp://localhost:1317#tcp://127.0.0.1:$((1317 + o))#" -e "s#^evm-chain-id = .*#evm-chain-id = 58930#" "$a"
  rm -f "$c.bak" "$a.bak"
}
height() { curl -s -m 2 "http://127.0.0.1:$1/status" | jq -r '.result.sync_info.latest_block_height // 0' 2>/dev/null || echo 0; }
wait_height() { for _ in $(seq 1 60); do [ "$(height "$1")" -ge "$2" ] 2>/dev/null && return 0; sleep 1; done; return 1; }

signers() { curl -s -m 2 "http://127.0.0.1:29657/commit?height=$1" | jq '[.result.signed_header.commit.signatures[]? | select(.block_id_flag == 2)] | length' 2>/dev/null || echo 0; }
echo "== A chain that is already running"
"$BIN" init founder --chain-id "$CHAIN_ID" --home "$F" >/dev/null 2>&1
"$BIN" config set client chain-id "$CHAIN_ID" --home "$F" >/dev/null
for k in validator treasury; do "$BIN" keys add "$k" "${KR[@]}" >/dev/null 2>&1; done
"$BIN" genesis add-genesis-account validator "10000000${E18}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account treasury "990000000${E18}aluxe" "${KR[@]}"
"$BIN" genesis gentx validator "1000000${E18}aluxe" --chain-id "$CHAIN_ID" --gas-prices 10000000000aluxe "${KR[@]}" >/dev/null 2>&1
"$BIN" genesis collect-gentxs --home "$F" >/dev/null 2>&1
ports "$F" 3000
"$BIN" start --home "$F" > "$TMP/founder.log" 2>&1 & echo $! > "$TMP/founder.pid"
wait_height 29657 5 || fail "the founder chain did not start"
pass "founder validator is producing blocks"

export LUXE_HOME="$J" GENESIS="$TMP/genesis.json" PEERS="$TMP/peers.txt" RPC=tcp://127.0.0.1:30657
cp "$F/config/genesis.json" "$GENESIS"
{ echo "# comment lines are ignored"; echo "$("$BIN" comet show-node-id --home "$F")@127.0.0.1:29656"; } > "$PEERS"
GENESIS_SHA256="$(shasum -a 256 "$GENESIS" | cut -d' ' -f1)"; export GENESIS_SHA256
JOIN="$ROOT/scripts/testnet-join.sh"

echo "== A new operator joins"
sed 's/founder/changed/' "$GENESIS" > "$TMP/bad.json"; echo " " >> "$TMP/bad.json"
if GENESIS="$TMP/bad.json" "$JOIN" setup joiner >/dev/null 2>&1; then fail "a tampered genesis was accepted"; fi
[ ! -e "$J" ] || fail "a refused genesis still created files"
pass "a tampered genesis is refused before anything is created"
"$JOIN" setup "Joiner One" > "$TMP/setup.out" 2>&1 || { cat "$TMP/setup.out"; fail "setup"; }
before="$(shasum -a 256 "$J/config/priv_validator_key.json")"
if "$JOIN" setup again >/dev/null 2>&1; then fail "setup ran over an existing key"; fi
[ "$before" = "$(shasum -a 256 "$J/config/priv_validator_key.json")" ] || fail "the existing key changed"
pass "setup works once and never overwrites an existing key"
ports "$J" 4000
"$JOIN" key >/dev/null 2>&1 || fail "key"
"$BIN" start --home "$J" > "$TMP/joiner.log" 2>&1 & echo $! > "$TMP/joiner.pid"
wait_height 30657 "$(height 29657)" || fail "the joiner did not sync"
for _ in $(seq 1 30); do "$JOIN" status | grep -q "Catching up:  false" && break; sleep 1; done
"$JOIN" status | grep -q "isn't validating yet" || fail "status before joining"
pass "the new node synced from block 1"

if "$JOIN" validate 100000 > "$TMP/poor.out" 2>&1; then fail "an unfunded account was accepted"; fi
grep -q "it needs more than 100000" "$TMP/poor.out" || { cat "$TMP/poor.out"; fail "wrong reason for refusing an unfunded account"; }
pass "an unfunded account is refused with a clear message"
ADDR="$("$BIN" keys show operator -a --keyring-backend test --home "$J")"
"$BIN" tx bank send treasury "$ADDR" "100010${E18}aluxe" --chain-id "$CHAIN_ID" --node tcp://127.0.0.1:29657 \
  --gas-prices 10000000000aluxe -y "${KR[@]}" >/dev/null || fail "funding"
for _ in $(seq 1 20); do [ "$("$BIN" q bank balance "$ADDR" aluxe --node "$RPC" -o json | jq -r .balance.amount)" != 0 ] && break; sleep 1; done
"$JOIN" validate 100000 || fail "validate"
for _ in $(seq 1 20); do "$JOIN" status | grep -q "active validator" && break; sleep 1; done
"$JOIN" status | grep -q "active validator" || fail "not in the validator set"
pass "the new node is an active validator"
if "$JOIN" validate 1 >/dev/null 2>&1; then fail "joined twice"; fi

echo "== Restart with double-sign protection on"
kill "$(cat "$TMP/joiner.pid")"; for _ in $(seq 1 20); do kill -0 "$(cat "$TMP/joiner.pid")" 2>/dev/null || break; sleep 0.5; done
kill -0 "$(cat "$TMP/founder.pid")" || fail "the founder stopped"
sleep 16   # more than 10 blocks, the window the protection checks
"$BIN" start --home "$J" > "$TMP/joiner2.log" 2>&1 & echo $! > "$TMP/joiner.pid"
wait_height 30657 "$(height 29657)" || fail "the joiner did not come back after a restart"
pass "the validator came back after a restart"

echo "== It really signs"
# While the founder holds over 2/3 it can finish blocks before the small validator's vote arrives
# (docs/JOIN_TESTNET.md), so first give the new validator over 1/3: then no block works without it.
VALOPER="$("$BIN" keys show operator --bech val -a --keyring-backend test --home "$J")"
"$BIN" tx staking delegate "$VALOPER" "700000${E18}aluxe" --from treasury --chain-id "$CHAIN_ID" --node tcp://127.0.0.1:29657 \
  --gas 400000 --gas-prices 10000000000aluxe -y "${KR[@]}" >/dev/null || fail "delegating"
power() { curl -s -m 2 http://127.0.0.1:30657/status | jq -r .result.validator_info.voting_power; }
for _ in $(seq 1 30); do [ "$(power)" = 800000 ] && break; sleep 1; done
[ "$(power)" = 800000 ] || fail "the new validator's stake is $(power)"
h="$(height 29657)"; wait_height 29657 $((h + 6)) || fail "the chain stopped: the new validator isn't signing"
for b in $((h + 3)) $((h + 4)) $((h + 5)); do
  [ "$(signers "$b")" = 2 ] || fail "$(signers "$b") of 2 validators signed block $b"
done
pass "both validators signed blocks $((h + 3)) to $((h + 5))"
echo "All join checks passed."
