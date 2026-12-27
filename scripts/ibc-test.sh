#!/usr/bin/env bash
# End-to-end IBC test between two independent LuxeChain networks on this machine.
#
#   luxechain-a  <-- relayer (Go relayer, build/rly) -->  luxechain-b
#
# Checks: client/connection/channel handshake, LUXE A->B as an IBC voucher, escrow
# accounting, return trip B->A, refund of a transfer that times out, refused receivers, and
# ICS-20 precompile atomicity (tests/evm/ics20-atomicity-test.js).
# Takes about 3-4 minutes. Usage: scripts/ibc-test.sh [--keep]  (--keep leaves it running)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/build/luxechaind"; RLY="$ROOT/build/rly"
NET="$ROOT/.ibc"; RHOME="$NET/rly"
KEEP=0; [ "${1:-}" = "--keep" ] && KEEP=1
[ -x "$BIN" ] && [ -x "$RLY" ] || { echo "Build first: make build && make relayer"; exit 1; }

E18=000000000000000000        # aluxe per LUXE = 10^18 (amounts built as strings)
py() { python3 -c "import sys; sys.exit(0 if ($1) else 1)"; }
CHAINS=(luxechain-a luxechain-b)
off()  { [ "$1" = luxechain-a ] && echo 1000 || echo 1100; }   # port offset per chain
home() { echo "$NET/$1"; }
rpc()  { echo "tcp://127.0.0.1:$(( 26657 + $(off "$1") ))"; }
# lc CHAIN ARGS...: run luxechaind against CHAIN's home with the test keyring.
lc()   { local c=$1; shift; "$BIN" "$@" --keyring-backend test --home "$(home "$c")"; }
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1"; }
pass() { echo "PASS  $*"; }
fail() { echo "FAIL  $*"; tail -20 "$NET/rly.log" 2>/dev/null || true; exit 1; }
bal()  { "$BIN" q bank balance "$2" "$3" --node "$(rpc "$1")" -o json | json 'd["balance"]["amount"]'; }
supply() { "$BIN" q bank total-supply --node "$(rpc "$1")" -o json \
             | json '{c["denom"]: int(c["amount"]) for c in d["supply"]}'; }
height() { curl -s --max-time 2 "http://127.0.0.1:$(( 26657 + $(off "$1") ))/status" \
             | json 'd["result"]["sync_info"]["latest_block_height"]' 2>/dev/null || echo 0; }
tx_code() { # chain hash
  for _ in $(seq 1 30); do
    out=$("$BIN" q tx "$2" --node "$(rpc "$1")" -o json 2>/dev/null || true)
    [ -n "$out" ] && { echo "$out" | json 'd["code"]'; return; }; sleep 1
  done; echo timeout; }
wait_for() { # seconds command...
  local n=$1; shift
  for _ in $(seq 1 "$n"); do "$@" && return 0; sleep 1; done; return 1; }

# Stops every process this test started, waits for it to exit, and removes its pid file,
# so a stale pid can never point at an unrelated process on a later run.
stop_all() {
  local p pid
  for p in "$NET"/*.pid; do
    [ -f "$p" ] || continue
    pid=$(cat "$p")
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
    rm -f "$p"
  done
}
cleanup() { [ "$KEEP" = 1 ] || stop_all; }
trap cleanup EXIT

# ---------------------------------------------------------------- chains
stop_all
rm -rf "$NET"; mkdir -p "$NET"

echo "== Setting up two chains"
for c in "${CHAINS[@]}"; do
  H=$(home "$c"); O=$(off "$c")
  "$BIN" init "node-$c" --chain-id "$c" --home "$H" >/dev/null 2>&1
  "$BIN" config set client chain-id "$c" --home "$H" >/dev/null
  lc "$c" keys add validator >/dev/null 2>&1
  lc "$c" keys add user >/dev/null 2>&1
  # The Go relayer signs with standard Cosmos keys, which LuxeChain also accepts.
  lc "$c" keys add relayer --key-type secp256k1 --coin-type 118 --output json 2>/dev/null | json 'd["mnemonic"]' > "$NET/$c.relayer.mnemonic"
  lc "$c" genesis add-genesis-account validator "10000000${E18}aluxe"
  lc "$c" genesis add-genesis-account relayer   "1000${E18}aluxe"
  lc "$c" genesis add-genesis-account user      "1000${E18}aluxe"
  lc "$c" keys add treasury >/dev/null 2>&1
  lc "$c" genesis add-genesis-account treasury  "989998000${E18}aluxe"
  lc "$c" genesis gentx validator "5000000${E18}aluxe" --chain-id "$c" --gas-prices 10000000000aluxe >/dev/null 2>&1
  "$BIN" genesis collect-gentxs --home "$H" >/dev/null 2>&1
  C="$H/config/config.toml"; A="$H/config/app.toml"
  sed -i.bak -e "s#tcp://127.0.0.1:26657#tcp://127.0.0.1:$((26657 + O))#" \
            -e "s#tcp://0.0.0.0:26656#tcp://127.0.0.1:$((26656 + O))#" \
            -e "s#tcp://127.0.0.1:26658#tcp://127.0.0.1:$((26658 + O))#" \
            -e "s#localhost:6060#localhost:$((6060 + O))#" \
            -e 's#^timeout_commit = .*#timeout_commit = "1s"#' "$C"
  sed -i.bak -e "s#127.0.0.1:8100#127.0.0.1:$((8100 + O))#" \
            -e "s#localhost:9090#127.0.0.1:$((9090 + O))#" \
            -e "s#tcp://localhost:1317#tcp://127.0.0.1:$((1317 + O))#" "$A"
  sed -i.bak '/^\[api\]/,/^\[/ s/^enable = false/enable = true/' "$A"   # REST API (explorer, tooling)
  # JSON-RPC, local only, for the ICS-20 precompile check at the end.
  sed -i.bak -e '/^\[json-rpc\]/,/^\[/ s/^enable = false/enable = true/' \
            -e "s#127.0.0.1:8545#127.0.0.1:$((8545 + O))#" -e "s#127.0.0.1:8546#127.0.0.1:$((8546 + O))#" "$A"
  rm -f "$C.bak" "$A.bak"   # -i.bak works with both BSD (macOS) and GNU (Linux) sed
  nohup "$BIN" start --home "$H" > "$NET/$c.log" 2>&1 &
  echo $! > "$NET/$c.pid"
done
for c in "${CHAINS[@]}"; do
  wait_for 90 bash -c "[ \$(curl -s http://127.0.0.1:$(( 26657 + $(off "$c") ))/status | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"result\"][\"sync_info\"][\"latest_block_height\"])' 2>/dev/null || echo 0) -ge 2 ]" \
    || fail "$c did not start"
done
pass "luxechain-a and luxechain-b are producing blocks"

# ---------------------------------------------------------------- relayer
echo "== Linking the chains with the relayer"
"$RLY" config init --home "$RHOME" >/dev/null
for c in "${CHAINS[@]}"; do
  cat > "$NET/$c.rly.json" <<EOF
{"type":"cosmos","value":{"key":"relayer","chain-id":"$c","rpc-addr":"http://127.0.0.1:$(( 26657 + $(off "$c") ))",
 "account-prefix":"luxe","keyring-backend":"test","gas-adjustment":1.5,"gas-prices":"10000000000aluxe",
 "min-gas-amount":0,"debug":false,"timeout":"20s","output-format":"json","sign-mode":"direct",
 "extra-codecs":[],"coin-type":118,"broadcast-mode":"batch"}}
EOF
  "$RLY" chains add --file "$NET/$c.rly.json" "$c" --home "$RHOME" >/dev/null
  "$RLY" keys restore "$c" relayer "$(cat "$NET/$c.relayer.mnemonic")" --home "$RHOME" >/dev/null
done
"$RLY" paths new luxechain-a luxechain-b a-b --home "$RHOME" >/dev/null
"$RLY" tx link a-b --src-port transfer --dst-port transfer --version ics20-1 --home "$RHOME" > "$NET/link.log" 2>&1 \
  || { tail -30 "$NET/link.log"; fail "handshake failed"; }
CH_A=$("$BIN" q ibc channel channels --node "$(rpc luxechain-a)" -o json | json 'd["channels"][0]["channel_id"]')
CH_B=$("$BIN" q ibc channel channels --node "$(rpc luxechain-b)" -o json | json 'd["channels"][0]["channel_id"]')
STATE=$("$BIN" q ibc channel channels --node "$(rpc luxechain-a)" -o json | json 'd["channels"][0]["state"]')
[ "$STATE" = STATE_OPEN ] || fail "channel state $STATE"
pass "light clients, connection and transfer channel open ($CH_A <-> $CH_B)"

nohup "$RLY" start a-b --home "$RHOME" > "$NET/rly.log" 2>&1 & disown
echo $! > "$NET/rly.pid"

ALICE=$(lc "luxechain-a" keys show user -a)
BOB=$(lc "luxechain-b" keys show user -a)
TX_A=(--chain-id luxechain-a --node "$(rpc luxechain-a)" --gas-prices 10000000000aluxe -y -o json --keyring-backend test --home "$(home luxechain-a)")
TX_B=(--chain-id luxechain-b --node "$(rpc luxechain-b)" --gas-prices 10000000000aluxe -y -o json --keyring-backend test --home "$(home luxechain-b)")
VOUCHER="ibc/$(python3 -c "import hashlib;print(hashlib.sha256(b'transfer/$CH_B/aluxe').hexdigest().upper())")"
SUPPLY_A0=$(supply luxechain-a)

# ---------------------------------------------------------------- A -> B
echo "== Sending 100 LUXE from luxechain-a to luxechain-b"
hash=$("$BIN" tx ibc-transfer transfer transfer "$CH_A" "$BOB" "100${E18}aluxe" --from user "${TX_A[@]}" | json 'd["txhash"]')
[ "$(tx_code luxechain-a "$hash")" = 0 ] || fail "transfer tx failed on A"
wait_for 60 bash -c "[ \"\$('$BIN' q bank balance '$BOB' '$VOUCHER' --node '$(rpc luxechain-b)' -o json | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"balance\"][\"amount\"])')\" = 100${E18} ]" \
  || fail "bob did not receive the voucher"
pass "bob on luxechain-b received 100 LUXE as $VOUCHER"
ESCROW=$("$BIN" q ibc-transfer total-escrow aluxe --node "$(rpc luxechain-a)" -o json | json 'd["amount"]["amount"]')
[ "$ESCROW" = "100${E18}" ] || fail "escrow on A is $ESCROW"
pass "100 LUXE locked in escrow on luxechain-a (not destroyed, not duplicated)"
TRACE=$("$BIN" q ibc-transfer denom "${VOUCHER#ibc/}" --node "$(rpc luxechain-b)" -o json 2>/dev/null \
          | json 'd["denom"]["base"]' 2>/dev/null || echo "?")
[ "$TRACE" = aluxe ] && pass "luxechain-b traces the voucher back to aluxe on $CH_B"

# ---------------------------------------------------------------- B -> A
echo "== Sending it back from luxechain-b to luxechain-a"
ALICE_BEFORE=$(bal luxechain-a "$ALICE" aluxe)
hash=$("$BIN" tx ibc-transfer transfer transfer "$CH_B" "$ALICE" "100${E18}$VOUCHER" --from user "${TX_B[@]}" | json 'd["txhash"]')
[ "$(tx_code luxechain-b "$hash")" = 0 ] || fail "return transfer failed on B"
wait_for 60 bash -c "python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= $ALICE_BEFORE + 100 * 10**18 else 1)' \$('$BIN' q bank balance '$ALICE' aluxe --node '$(rpc luxechain-a)' -o json | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"balance\"][\"amount\"])')" \
  || fail "alice did not get LUXE back"
pass "alice on luxechain-a got 100 LUXE back"
[ "$(bal luxechain-b "$BOB" "$VOUCHER")" = 0 ] || fail "bob still holds vouchers"
VSUPPLY=$(supply luxechain-b | python3 -c "import sys,ast; print(ast.literal_eval(sys.stdin.read()).get('$VOUCHER', 0))")
[ "$VSUPPLY" = 0 ] || fail "voucher supply on B is $VSUPPLY"
ESCROW=$("$BIN" q ibc-transfer total-escrow aluxe --node "$(rpc luxechain-a)" -o json | json 'd["amount"]["amount"]')
[ "$ESCROW" = 0 ] || fail "escrow on A is $ESCROW"
pass "vouchers burned on luxechain-b, escrow on luxechain-a released to 0"

# ---------------------------------------------------------------- timeout refund
echo "== Transfer that times out is refunded"
kill "$(cat "$NET/rly.pid")"; rm -f "$NET/rly.pid"
ALICE_BEFORE=$(bal luxechain-a "$ALICE" aluxe)
hash=$("$BIN" tx ibc-transfer transfer transfer "$CH_A" "$BOB" "50${E18}aluxe" --from user \
        --packet-timeout-timestamp 15000000000 --packet-timeout-height 0-0 "${TX_A[@]}" | json 'd["txhash"]')
[ "$(tx_code luxechain-a "$hash")" = 0 ] || fail "timeout transfer tx failed"
py "$(bal luxechain-a "$ALICE" aluxe) <= $ALICE_BEFORE - 50 * 10**18" || fail "funds not escrowed"
echo "      50 LUXE escrowed; relayer is offline; waiting for the 15s timeout..."
sleep 25
nohup "$RLY" start a-b --home "$RHOME" > "$NET/rly.log" 2>&1 & disown
echo $! > "$NET/rly.pid"
wait_for 90 bash -c "python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= $ALICE_BEFORE - 10**16 else 1)' \$('$BIN' q bank balance '$ALICE' aluxe --node '$(rpc luxechain-a)' -o json | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"balance\"][\"amount\"])')" \
  || fail "timed-out transfer was not refunded"
[ "$(bal luxechain-b "$BOB" "$VOUCHER")" = 0 ] || fail "bob received a timed-out packet"
pass "packet expired before delivery, so alice was refunded and bob got nothing"

# ---------------------------------------------------------------- refused receivers
# The native LUXE ERC-20 address (refused by app/native_erc20_guard.go) and the staking
# precompile (a standard blocked address) must both reject incoming transfers; the sending
# chain then refunds them.
for target in \
    "luxe1amhwamhwamhwamhwamhwamhwamhwamhww0k6uk:native ERC-20 address" \
    "luxe1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqzqq5yj04h:staking precompile"; do
  BLOCKED="${target%%:*}"; WHAT="${target#*:}"
  echo "== Transfer to luxechain-b's $WHAT is rejected and refunded"
  ALICE_BEFORE=$(bal luxechain-a "$ALICE" aluxe)
  hash=$("$BIN" tx ibc-transfer transfer transfer "$CH_A" "$BLOCKED" "20${E18}aluxe" --from user "${TX_A[@]}" | json 'd["txhash"]')
  [ "$(tx_code luxechain-a "$hash")" = 0 ] || fail "transfer to $WHAT failed on A"
  wait_for 90 bash -c "python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= $ALICE_BEFORE - 10**16 else 1)' \$('$BIN' q bank balance '$ALICE' aluxe --node '$(rpc luxechain-a)' -o json | python3 -c 'import sys,json;print(json.load(sys.stdin)[\"balance\"][\"amount\"])')" \
    || fail "transfer to $WHAT was not refunded"
  [ "$(bal luxechain-b "$BLOCKED" "$VOUCHER")" = 0 ] || fail "$WHAT on B received vouchers"
  ESCROW=$("$BIN" q ibc-transfer total-escrow aluxe --node "$(rpc luxechain-a)" -o json | json 'd["amount"]["amount"]')
  [ "$ESCROW" = 0 ] || fail "escrow on A is $ESCROW after the refund"
  pass "luxechain-b refused the packet to its $WHAT; alice refunded, escrow back to 0"
done

# ---------------------------------------------------------------- invariants
SUPPLY_A1=$(supply luxechain-a)
[ "$SUPPLY_A0" = "$SUPPLY_A1" ] || fail "supply on A changed: $SUPPLY_A0 -> $SUPPLY_A1"
pass "native LUXE supply on luxechain-a unchanged through every transfer"

# ---------------------------------------------------------------- ICS-20 precompile atomicity
# Last, because its positive control leaves 1 LUXE escrowed on A (delivered to bob on B).
echo "== ICS-20 precompile: a reverted EVM transfer leaves no escrow and sends no packet"
(cd "$ROOT/tests/evm" && [ -d node_modules ] || npm install --silent >/dev/null 2>&1)
RPC="http://127.0.0.1:$((8545 + $(off luxechain-a)))" API="http://127.0.0.1:$((1317 + $(off luxechain-a)))" \
  LUXE_HOME="$(home luxechain-a)" KEY=user CHANNEL="$CH_A" RECEIVER="$BOB" \
  node "$ROOT/tests/evm/ics20-atomicity-test.js" | sed 's/^/      /' \
  || fail "ICS-20 precompile atomicity"
pass "ICS-20 precompile: transfers that revert (directly or in a sub-call) leave no trace"

echo
echo "All IBC checks passed (A height $(height luxechain-a), B height $(height luxechain-b))."
if [ "$KEEP" = 1 ]; then echo "Chains and relayer left running (--keep). Logs in .ibc/."; fi
