#!/usr/bin/env bash
# End-to-end Cosmos-side check against a running local network (scripts/start.sh).
# For the Ethereum side, run: (cd tests/evm && npm test)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
B="$ROOT/build/luxechaind"
H=(--home "$ROOT/.localnet")
KR=(--home "$ROOT/.localnet" --keyring-backend test)
TX=(--chain-id luxechain-local-1 --gas-prices 10000000000aluxe -y -o json "${KR[@]}")
E18=000000000000000000
json() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1]))" "$1"; }
py()   { python3 -c "import sys; sys.exit(0 if ($1) else 1)"; }
height() { "$B" status "${H[@]}" | json 'd["sync_info"]["latest_block_height"]'; }
bal() { "$B" q bank balance "$1" aluxe "${H[@]}" -o json | json 'd["balance"]["amount"]'; }
wait_tx() {
  for _ in $(seq 1 20); do
    out=$("$B" q tx "$1" "${H[@]}" -o json 2>/dev/null || true)
    [ -n "$out" ] && { echo "$out" | json 'd["code"]'; return; }
    sleep 1
  done
  echo "timeout"
}
fail() { echo "FAIL: $*"; exit 1; }

ALICE=$("$B" keys show alice -a "${KR[@]}")
VAL=$("$B" keys show validator --bech val -a "${KR[@]}")
SUPPLY_BEFORE=$("$B" q bank total-supply "${H[@]}" -o json | json '[c["amount"] for c in d["supply"] if c["denom"]=="aluxe"][0]')
ALICE_BEFORE=$(bal "$ALICE")
echo "Block height:   $(height)"

# 1. Transfer 1,000 LUXE from treasury to alice.
hash=$("$B" tx bank send treasury "$ALICE" "1000${E18}aluxe" "${TX[@]}" | json 'd["txhash"]')
code=$(wait_tx "$hash"); [ "$code" = "0" ] || fail "send tx code $code"
ALICE_AFTER=$(bal "$ALICE")
py "$ALICE_AFTER - $ALICE_BEFORE == 1000 * 10**18" || fail "alice balance $ALICE_BEFORE -> $ALICE_AFTER"
echo "PASS transfer:  alice received 1,000 LUXE"

# 2. Alice stakes 500 LUXE with the validator.
hash=$("$B" tx staking delegate "$VAL" "500${E18}aluxe" --from alice "${TX[@]}" | json 'd["txhash"]')
code=$(wait_tx "$hash"); [ "$code" = "0" ] || fail "delegate tx code $code"
DEL=$("$B" q staking delegation "$ALICE" "$VAL" "${H[@]}" -o json | json 'd["delegation_response"]["balance"]["amount"]')
py "$DEL >= 500 * 10**18" || fail "delegation $DEL"
echo "PASS staking:   alice has $(python3 -c "print($DEL // 10**18)") LUXE staked"

# 3. Overspending is rejected.
hash=$("$B" tx bank send alice "$ALICE" "999999999${E18}aluxe" "${TX[@]}" 2>/dev/null | json 'd.get("txhash","")' 2>/dev/null || true)
if [ -n "$hash" ]; then code=$(wait_tx "$hash"); [ "$code" != "0" ] || fail "overspend accepted"; fi
echo "PASS overspend: rejected"

# 3b. Cosmos-side sends to the native LUXE ERC-20 address are refused (app/native_erc20_guard.go):
#     no key controls it, so funds sent there would be lost. Both address forms are checked.
NATIVE_ERC20="luxe1amhwamhwamhwamhwamhwamhwamhwamhww0k6uk"   # bech32 of 0xEeee…EEeE
NATIVE_BEFORE=$(bal "$NATIVE_ERC20")
for to in "$NATIVE_ERC20" "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE"; do
  out=$("$B" tx bank send alice "$to" "1${E18}aluxe" "${TX[@]}" 2>&1 || true)
  code=$(echo "$out" | json 'd.get("code", 0)' 2>/dev/null || echo "rejected")
  if [ "$code" = "0" ]; then
    code=$(wait_tx "$(echo "$out" | json 'd["txhash"]')")
    [ "$code" != "0" ] || fail "bank send to native ERC-20 address ($to) accepted"
  fi
done
[ "$(bal "$NATIVE_ERC20")" = "$NATIVE_BEFORE" ] || fail "native ERC-20 address balance changed"
echo "PASS guard:     bank sends to the native ERC-20 address refused (bech32 and 0x forms)"

# 3c. A transaction with more than 32 messages is refused (app/luxe_ante.go).
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
"$B" tx bank send alice "$ALICE" "1aluxe" --generate-only "${TX[@]}" > "$TMP/one.json"
python3 - "$TMP/one.json" "$TMP/many.json" <<'PY'
import json, sys
tx = json.load(open(sys.argv[1]))
tx["body"]["messages"] = tx["body"]["messages"] * 33
tx["auth_info"]["fee"]["gas_limit"] = "3000000"
tx["auth_info"]["fee"]["amount"] = [{"denom": "aluxe", "amount": str(3000000 * 10**10)}]
json.dump(tx, open(sys.argv[2], "w"))
PY
"$B" tx sign "$TMP/many.json" --from alice --chain-id luxechain-local-1 "${KR[@]}" -o json > "$TMP/signed.json"
out=$("$B" tx broadcast "$TMP/signed.json" "${H[@]}" -o json 2>&1 || true)
echo "$out" | grep -q "more than 32 messages" || fail "33-message transaction not refused: $out"
echo "PASS tx size:   a 33-message transaction is refused"

# 3d. Governance can't switch inflation on (app/fixed_supply.go): refused at submission.
GOV=$("$B" q auth module-account gov "${H[@]}" -o json | json 'd["account"]["value"]["address"]')
cat > "$TMP/prop.json" <<JSON
{"messages":[{"@type":"/cosmos.mint.v1beta1.MsgUpdateParams","authority":"$GOV","params":{
 "mint_denom":"aluxe","inflation_rate_change":"0.1","inflation_max":"0.05","inflation_min":"0",
 "goal_bonded":"0.67","blocks_per_year":"6311520"}}],
 "deposit":"2500${E18}aluxe","title":"Turn on inflation","summary":"should be refused"}
JSON
out=$("$B" tx gov submit-proposal "$TMP/prop.json" --from alice "${TX[@]}" 2>&1 || true)
echo "$out" | grep -q "fixed supply" || fail "inflation proposal not refused: $out"
echo "PASS fixed supply: a proposal to turn on inflation is refused"

# 4. Supply is fixed: no inflation, nothing minted.
INFL=$("$B" q mint inflation "${H[@]}" -o json | json 'd["inflation"]')
SUPPLY_AFTER=$("$B" q bank total-supply "${H[@]}" -o json | json '[c["amount"] for c in d["supply"] if c["denom"]=="aluxe"][0]')
py "float('$INFL') == 0" || fail "inflation $INFL"
py "$SUPPLY_AFTER <= $SUPPLY_BEFORE" || fail "supply grew $SUPPLY_BEFORE -> $SUPPLY_AFTER"
echo "PASS supply:    $(python3 -c "print(f'{$SUPPLY_AFTER / 10**18:,.0f}')") LUXE, inflation 0"

echo "Block height:   $(height)"
echo "All checks passed."
