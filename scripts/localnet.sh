#!/usr/bin/env bash
# Creates a fresh single-validator LuxeChain network on this machine, with the Ethereum
# JSON-RPC endpoint on http://127.0.0.1:8545 (EVM chain ID 5893).
# Usage: scripts/localnet.sh [--reset]   then   scripts/start.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/build/luxechaind"
HOME_DIR="$ROOT/.localnet"
CHAIN_ID="luxechain-local-1"
KR=(--keyring-backend test --home "$HOME_DIR")
luxe() { echo "${1}000000000000000000"; }   # whole LUXE -> aluxe (18 decimals)

# Supply: 1,000,000,000 LUXE total, fixed.
VALIDATOR_FUNDS=$(luxe 10000000)     #  10,000,000 LUXE
ALICE_FUNDS=$(luxe 10000)            #      10,000 LUXE
TREASURY_FUNDS=$(luxe 989990000)     # 989,990,000 LUXE
SELF_STAKE=$(luxe 5000000)           #   5,000,000 LUXE staked by the validator

[ -x "$BIN" ] || { echo "Build first: make build"; exit 1; }
if [ -d "$HOME_DIR" ]; then
  if [ "${1:-}" = "--reset" ]; then rm -rf "$HOME_DIR"; else echo "$HOME_DIR exists. Use --reset to recreate."; exit 1; fi
fi

"$BIN" init node0 --chain-id "$CHAIN_ID" --home "$HOME_DIR" >/dev/null 2>&1
"$BIN" config set client chain-id "$CHAIN_ID" --home "$HOME_DIR" >/dev/null
"$BIN" config set client keyring-backend test --home "$HOME_DIR" >/dev/null

# Ethereum-style keys (eth_secp256k1, coin type 60): importable into MetaMask.
for k in validator treasury alice; do "$BIN" keys add "$k" "${KR[@]}" >/dev/null 2>&1; done

"$BIN" genesis add-genesis-account validator "${VALIDATOR_FUNDS}aluxe" "${KR[@]}"
"$BIN" genesis add-genesis-account treasury  "${TREASURY_FUNDS}aluxe"  "${KR[@]}"
"$BIN" genesis add-genesis-account alice     "${ALICE_FUNDS}aluxe"     "${KR[@]}"
"$BIN" genesis gentx validator "${SELF_STAKE}aluxe" --chain-id "$CHAIN_ID" --moniker node0 \
  --gas-prices 10000000000aluxe "${KR[@]}" >/dev/null 2>&1
"$BIN" genesis collect-gentxs --home "$HOME_DIR" >/dev/null 2>&1

# Local-only tweaks (LUXE metadata, zero inflation and the EVM setup come from the binary).
python3 - "$HOME_DIR/config/genesis.json" <<'PY'
import json, sys
p = sys.argv[1]; g = json.load(open(p)); s = g["app_state"]
s["gov"]["params"]["voting_period"] = "120s"
s["gov"]["params"]["expedited_voting_period"] = "60s"
json.dump(g, open(p, "w"), indent=2)
PY
"$BIN" genesis validate-genesis --home "$HOME_DIR" >/dev/null

A="$HOME_DIR/config/app.toml"; C="$HOME_DIR/config/config.toml"
sed -i.bak '/^\[api\]/,/^\[/ s/^enable = false/enable = true/' "$A"
sed -i.bak '/^\[json-rpc\]/,/^\[/ s/^enable = false/enable = true/' "$A"
sed -i.bak 's/^timeout_commit = .*/timeout_commit = "2s"/' "$C"
rm -f "$HOME_DIR"/config/*.bak

echo "LuxeChain local network created."
echo "  Chain ID:      $CHAIN_ID   (EVM chain ID 5893)"
echo "  Home:          $HOME_DIR"
echo "  Ethereum RPC:  http://127.0.0.1:8545"
for k in validator treasury alice; do
  echo "  $k: $("$BIN" keys show "$k" -a "${KR[@]}")  /  $("$BIN" debug addr "$("$BIN" keys show "$k" -a "${KR[@]}")" 2>/dev/null | awk '/Address hex:/{print $3}')"
done
echo "Start it with: scripts/start.sh"
