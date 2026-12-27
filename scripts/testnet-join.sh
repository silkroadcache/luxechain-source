#!/usr/bin/env bash
# Joins the running LuxeChain testnet (luxechain-testnet-1) with your own node, then as a validator.
# Guide: docs/JOIN_TESTNET.md. (validator-join.sh is for a genesis ceremony, before a chain starts.)
#
#   testnet-join.sh setup <moniker> [public IPv4]   create the node (its own new keys) and configure it
#   testnet-join.sh key                             create your operator key; prints the address to send us
#   testnet-join.sh status                          is the node synced? is it validating?
#   testnet-join.sh validate <self-stake LUXE>      become a validator (synced and funded nodes only)
#
# Environment: LUXE_HOME (default ~/.luxechain), BIN (default ./luxechaind, else the one on PATH),
# GENESIS, PEERS (default: genesis.json and peers.txt next to this script), KEYRING (default file:
# encrypted, asks for a passphrase), KEY_NAME (default operator), RPC (default the local node).
# Optional for validate: COMMISSION (default 0.05), WEBSITE, SECURITY_CONTACT, DETAILS.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
CHAIN_ID="${CHAIN_ID:-luxechain-testnet-1}"
EVM_CHAIN_ID=58930   # testnet only, so test transactions can't be replayed on mainnet (5893)
GENESIS_SHA256="${GENESIS_SHA256:-43cc1a9cfe6008aa8ef56260f2c98e1da67e33021281db90caf624b8b8b52c28}"
LUXE_HOME="${LUXE_HOME:-$HOME/.luxechain}"
GENESIS="${GENESIS:-$DIR/genesis.json}"
PEERS="${PEERS:-$DIR/peers.txt}"
KEYRING="${KEYRING:-file}"
KEY_NAME="${KEY_NAME:-operator}"
RPC="${RPC:-tcp://127.0.0.1:26657}"
E18=000000000000000000
CFG="$LUXE_HOME/config"
if [ -z "${BIN:-}" ]; then
  BIN="$DIR/luxechaind"
  [ -x "$BIN" ] || BIN="$(command -v luxechaind || true)"
fi

die() { echo "Error: $*" >&2; exit 1; }
[ -n "$BIN" ] && [ -x "$BIN" ] || die "luxechaind not found: install it, or set BIN"
command -v jq >/dev/null || die "jq is needed (apt install jq)"
lc() { "$BIN" "$@" --home "$LUXE_HOME"; }
sha() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
plain() { [[ "$2" =~ ^[A-Za-z0-9\ ._:/@+,\&\(\)-]*$ ]] || die "$1 has characters that aren't allowed"; }
# set_key FILE KEY VALUE: replaces a setting that appears exactly once in the file.
set_key() {
  [ "$(grep -c "^$2 = " "$1")" = 1 ] || die "setting $2 not found once in $1"
  sed -i.bak "s|^$2 = .*|$2 = $3|" "$1"; rm -f "$1.bak"
}
node_status() { curl -s -m 5 "${RPC/tcp:/http:}/status" || true; }

cmd_setup() {
  local moniker="${1:-}" ip="${2:-}" peers
  [ -n "$moniker" ] || die "usage: setup <moniker> [public IPv4]"
  plain "The moniker" "$moniker"
  [ -z "$ip" ] || [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "not an IPv4 address: $ip"
  [ ! -e "$CFG/priv_validator_key.json" ] || die "$LUXE_HOME already has a validator key; refusing to touch it"
  [ -f "$GENESIS" ] || die "genesis file not found: $GENESIS"
  [ -f "$PEERS" ] || die "peers file not found: $PEERS"
  [ "$(sha "$GENESIS")" = "$GENESIS_SHA256" ] || die "genesis.json has the wrong SHA-256. Do not continue; download it again."
  peers="$(grep -vE '^[[:space:]]*(#|$)' "$PEERS" | paste -sd, -)"
  [[ "$peers" =~ ^[0-9a-f]{40}@[^\"\|]+$ ]] || die "no usable peer in $PEERS"
  lc init "$moniker" --chain-id "$CHAIN_ID" >/dev/null 2>&1 || die "luxechaind init failed"
  cp "$GENESIS" "$CFG/genesis.json"
  lc config set client chain-id "$CHAIN_ID" >/dev/null
  lc config set client keyring-backend "$KEYRING" >/dev/null
  set_key "$CFG/app.toml" evm-chain-id "$EVM_CHAIN_ID"
  set_key "$CFG/config.toml" persistent_peers "\"$peers\""
  # A second copy of this node with the same key refuses to start instead of double-signing.
  set_key "$CFG/config.toml" double_sign_check_height 10
  [ -z "$ip" ] || set_key "$CFG/config.toml" external_address "\"$ip:26656\""
  chmod 700 "$CFG"
  echo "Node created in $LUXE_HOME. Checking the settings:"
  lc doctor || die "doctor reported FAIL: fix that before starting"
  echo
  echo "Back up offline: $CFG/priv_validator_key.json. Never run it on two machines at once."
  echo "Next: start the node and let it sync (docs/JOIN_TESTNET.md, step 3)."
}

cmd_key() {
  [ -f "$CFG/genesis.json" ] || die "run setup first"
  echo "Creating the operator key \"$KEY_NAME\". WRITE DOWN the words it shows and keep them offline."
  lc keys add "$KEY_NAME" --keyring-backend "$KEYRING"
  echo
  echo "Send us only the luxe1... address above. Never send the words or any key file to anyone."
}

cmd_status() {
  local s v
  s="$(node_status)"
  [ -n "$s" ] || die "the node isn't answering at $RPC. Is it running?"
  echo "$s" | jq -r '"Network:      \(.result.node_info.network)\nHeight:       \(.result.sync_info.latest_block_height) (\(.result.sync_info.latest_block_time))\nCatching up:  \(.result.sync_info.catching_up)\nVoting power: \(.result.validator_info.voting_power)"'
  v="$(echo "$s" | jq -r .result.validator_info.voting_power)"
  if [ "$v" != 0 ]; then echo "This node is an active validator."; else echo "This node isn't validating yet."; fi
}

cmd_validate() {
  local stake="${1:-}" s addr bal have f commission="${COMMISSION:-0.05}" out hash code
  [[ "$stake" =~ ^[1-9][0-9]{0,8}$ ]] || die "usage: validate <self-stake in whole LUXE>"
  [[ "$commission" =~ ^0\.[0-9]{1,18}$ ]] || die "COMMISSION must look like 0.05"
  plain WEBSITE "${WEBSITE:-}"; plain SECURITY_CONTACT "${SECURITY_CONTACT:-}"; plain DETAILS "${DETAILS:-}"
  s="$(node_status)"
  [ -n "$s" ] || die "the node isn't answering at $RPC. Is it running?"
  [ "$(echo "$s" | jq -r .result.node_info.network)" = "$CHAIN_ID" ] || die "this node isn't on $CHAIN_ID"
  # Joining before the node has caught up would mean missing blocks from the first minute.
  [ "$(echo "$s" | jq -r .result.sync_info.catching_up)" = false ] || die "the node is still syncing; wait until status says Catching up: false"
  [ "$(echo "$s" | jq -r .result.validator_info.voting_power)" = 0 ] || die "this node is already a validator"
  addr="$(lc keys show "$KEY_NAME" -a --keyring-backend "$KEYRING")"
  bal="$(lc q bank balance "$addr" aluxe --node "$RPC" -o json | jq -r .balance.amount)"
  if [ "${#bal}" -gt 18 ]; then have="${bal:0:${#bal}-18}"; else have=0; fi
  [ "$have" -gt "$stake" ] || die "$addr has $have test LUXE; it needs more than $stake (stake plus the fee)"
  f="$(mktemp)"
  jq -n --argjson pubkey "$(lc comet show-validator)" --arg amount "${stake}${E18}aluxe" \
    --arg moniker "$(echo "$s" | jq -r .result.node_info.moniker)" --arg website "${WEBSITE:-}" \
    --arg security "${SECURITY_CONTACT:-}" --arg details "${DETAILS:-}" --arg rate "$commission" \
    '{pubkey:$pubkey, amount:$amount, moniker:$moniker, identity:"", website:$website, security:$security, details:$details,
      "commission-rate":$rate, "commission-max-rate":"0.20", "commission-max-change-rate":"0.01", "min-self-delegation":"1"}' > "$f"
  echo "Joining as \"$(jq -r .moniker "$f")\" with $stake test LUXE from $addr"
  out="$(lc tx staking create-validator "$f" --from "$KEY_NAME" --chain-id "$CHAIN_ID" --keyring-backend "$KEYRING" \
    --node "$RPC" --gas 400000 --gas-prices 10000000000aluxe -y -o json)" || { rm -f "$f"; die "the transaction was not sent"; }
  rm -f "$f"
  [ "$(echo "$out" | jq -r .code)" = 0 ] || die "refused: $(echo "$out" | jq -r .raw_log)"
  hash="$(echo "$out" | jq -r .txhash)"
  for _ in $(seq 1 30); do
    code="$(lc q tx "$hash" --node "$RPC" -o json 2>/dev/null | jq -r .code || true)"
    [ -z "$code" ] || break
    sleep 2
  done
  [ "$code" = 0 ] || die "transaction $hash did not succeed (code ${code:-unknown})"
  echo "Done: $hash. In about two blocks, status should show your voting power."
}

case "${1:-}" in
  setup) shift; cmd_setup "$@" ;;
  key) cmd_key ;;
  status) cmd_status ;;
  validate) shift; cmd_validate "$@" ;;
  *) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
