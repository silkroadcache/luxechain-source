#!/usr/bin/env bash
# Fault-tolerance test for a running 4-validator testnet (scripts/testnet-start.sh).
# Takes about 3 minutes. Leaves all 4 validators running and bonded at the end.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; NET="$ROOT/.testnet"; BIN="$ROOT/build/luxechaind"
[ "$(cat "$NET/size" 2>/dev/null)" = 4 ] || { echo "Needs a running 4-validator testnet."; exit 1; }
node() { echo "tcp://127.0.0.1:$((26657 + $1*100))"; }
rpc()  { echo "http://127.0.0.1:$((26657 + $1*100))"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1"; }
height() { curl -s --max-time 2 "$(rpc "$1")/status" | json 'd["result"]["sync_info"]["latest_block_height"]'; }
peers()  { curl -s --max-time 2 "$(rpc "$1")/net_info" | json 'd["result"]["n_peers"]'; }
val()    { "$BIN" q staking validators --node "$(node "$1")" -o json \
             | python3 -c "import sys,json; v=[x for x in json.load(sys.stdin)['validators'] if x['description']['moniker']=='$2'][0]; print(v['$3'] if '$3' in v else False)"; }
bonded() { "$BIN" q staking validators --node "$(node "$1")" -o json | json 'sum(v["status"]=="BOND_STATUS_BONDED" for v in d["validators"])'; }
py()   { python3 -c "import sys; sys.exit(0 if ($1) else 1)"; }
E18=000000000000000000
GAS=(--gas-prices 10000000000aluxe)
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; exit 1; }
advances() { # node, seconds -> 0 if the chain grows by >=2 blocks
  local a b; a=$(height "$1"); sleep "$2"; b=$(height "$1"); [ $((b - a)) -ge 2 ]; }
tx_code() { # node, hash
  for _ in $(seq 1 20); do
    out=$("$BIN" q tx "$2" --node "$(node "$1")" -o json 2>/dev/null || true)
    [ -n "$out" ] && { echo "$out" | json 'd["code"]'; return; }; sleep 1
  done; echo timeout; }

echo "== 1. Network formed"
# Right after testnet-start.sh the nodes may still be starting: wait (up to 60 s) until every
# node answers RPC, sees its 3 peers and has produced a couple of blocks.
for _ in $(seq 1 60); do
  ready=1
  for i in 0 1 2 3; do
    p=$(peers "$i" 2>/dev/null || echo 0); h=$(height "$i" 2>/dev/null || echo 0)
    [ "${p:-0}" -ge 3 ] && [ "${h:-0}" -ge 2 ] || ready=0
  done
  [ "$ready" = 1 ] && break; sleep 1
done
for i in 0 1 2 3; do [ "$(peers "$i")" -ge 3 ] || fail "validator$i has $(peers "$i") peers"; done
pass "every node is connected to the other 3"
[ "$(bonded 0)" = 4 ] || fail "bonded validators: $(bonded 0)"
pass "4 validators bonded"
h0=$(height 0); h3=$(height 3); [ $((h0 > h3 ? h0 - h3 : h3 - h0)) -le 2 ] || fail "heights diverge $h0 vs $h3"
pass "nodes agree on height ($h0)"
for i in 0 1 2 3; do
  cid=$(curl -s -X POST -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' \
        "http://127.0.0.1:$((8545 + i*100))" | json 'd["result"]')
  [ "$cid" = 0xe632 ] || fail "validator$i Ethereum RPC returned $cid"
done
pass "every node serves Ethereum JSON-RPC with testnet chain ID 58930"

echo "== 2. Transactions propagate"
VAL3=$("$BIN" keys show val3 -a --keyring-backend test --home "$NET/node3")
before=$("$BIN" q bank balance "$VAL3" aluxe --node "$(node 3)" -o json | json 'd["balance"]["amount"]')
hash=$("$BIN" tx bank send treasury "$VAL3" "1000${E18}aluxe" --keyring-backend test --home "$NET/node0" \
        --chain-id luxechain-testnet-1 "${GAS[@]}" --node "$(node 2)" -y -o json | json 'd["txhash"]')
[ "$(tx_code 0 "$hash")" = 0 ] || fail "transfer failed"
after=$("$BIN" q bank balance "$VAL3" aluxe --node "$(node 3)" -o json | json 'd["balance"]["amount"]')
py "$after - $before == 1000 * 10**18" || fail "balance on node3 $before -> $after"
pass "sent via node2, confirmed on node0 and node3"

echo "== 3. One validator offline: chain keeps going"
"$ROOT/scripts/testnet-stop.sh" 3 >/dev/null
advances 0 20 || fail "chain stalled with 3 of 4 validators"
pass "3 of 4 validators (75% > 2/3) keep producing blocks"

echo "== 4. Offline validator is jailed and slashed"
stake_before=$(val 0 validator3 tokens)
for _ in $(seq 1 60); do [ "$(val 0 validator3 jailed)" = True ] && break; sleep 1; done
[ "$(val 0 validator3 jailed)" = True ] || fail "validator3 not jailed"
stake_after=$(val 0 validator3 tokens)
py "$stake_after < $stake_before" || fail "validator3 not slashed"
pass "validator3 jailed for downtime, stake slashed $(python3 -c "print(($stake_before - $stake_after) // 10**18)") LUXE"

echo "== 5. Too few validators: chain halts safely"
"$ROOT/scripts/testnet-stop.sh" 2 >/dev/null
sleep 6
a=$(height 0); sleep 20; b=$(height 0)
[ "$a" = "$b" ] || fail "chain advanced $a -> $b with only 2 of 3 active validators"
pass "with 2 of 3 active (66.7%, not > 2/3) the chain stops instead of risking a fork"

echo "== 6. Recovery"
"$ROOT/scripts/testnet-start.sh" 2 >/dev/null
for _ in $(seq 1 30); do advances 0 3 && break; done
advances 0 15 || fail "chain did not resume"
pass "validator2 back: chain resumes"
"$ROOT/scripts/testnet-start.sh" 3 >/dev/null
for _ in $(seq 1 60); do
  h3=$(height 3 2>/dev/null || echo 0); h0=$(height 0)
  [ "$h3" -ge $((h0 - 1)) ] && break; sleep 1
done
[ "$(height 3)" -ge $(( $(height 0) - 1 )) ] || fail "validator3 did not catch up"
pass "validator3 restarted and caught up to height $(height 3)"

echo "   waiting out validator3's 60s jail..."
for _ in $(seq 1 90); do
  until_ts=$("$BIN" q slashing signing-info "$("$BIN" comet show-validator --home "$NET/node3")" --node "$(node 0)" -o json \
              | json 'd["val_signing_info"]["jailed_until"]')
  python3 -c "import sys,datetime; t=sys.argv[1][:19]; sys.exit(0 if datetime.datetime.utcnow() > datetime.datetime.fromisoformat(t) + datetime.timedelta(seconds=3) else 1)" "$until_ts" && break
  sleep 2
done
hash=$("$BIN" tx slashing unjail --from val3 --keyring-backend test --home "$NET/node3" \
        --chain-id luxechain-testnet-1 "${GAS[@]}" --node "$(node 3)" -y -o json | json 'd["txhash"]')
[ "$(tx_code 0 "$hash")" = 0 ] || fail "unjail failed"
for _ in $(seq 1 15); do [ "$(bonded 0)" = 4 ] && break; sleep 1; done
[ "$(bonded 0)" = 4 ] || fail "validator3 not re-bonded"
pass "validator3 unjailed itself and is back in the active set (4 bonded)"

echo
echo "All fault-tolerance checks passed at height $(height 0)."
