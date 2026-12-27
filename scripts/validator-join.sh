#!/usr/bin/env bash
# Genesis ceremony, validator side. The coordinator runs scripts/genesis-coordinator.sh.
# See docs/VALIDATOR_ONBOARDING.md for the whole timeline.
#
#   validator-join.sh init <moniker>
#       Creates the node and your operator key. Send the printed luxe1... address to the coordinator.
#   validator-join.sh gentx <pre-genesis.json> <sha256> <self-stake LUXE> <public IP>
#       Signs your genesis transaction. Send the printed gentx file to the coordinator.
#   validator-join.sh finalize <genesis.json> <sha256> <peers.txt>
#       Installs the final genesis, sets peers and runs luxechaind doctor.
#
# Environment: LUXE_HOME (default ~/.luxechain), CHAIN_ID (default luxechain-testnet-1),
# KEY_NAME (default validator), KEYRING (default file: encrypted, asks for a passphrase),
# P2P_PORT (default 26656), BIN (default luxechaind on PATH, else build/luxechaind).
# Optional for gentx: WEBSITE, SECURITY_CONTACT, DETAILS, COMMISSION (default 0.05).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LUXE_HOME="${LUXE_HOME:-$HOME/.luxechain}"
CHAIN_ID="${CHAIN_ID:-luxechain-testnet-1}"
KEY_NAME="${KEY_NAME:-validator}"
KEYRING="${KEYRING:-file}"
P2P_PORT="${P2P_PORT:-26656}"
if [ -z "${BIN:-}" ]; then
  BIN="$(command -v luxechaind || true)"
  [ -n "$BIN" ] || BIN="$ROOT/build/luxechaind"
fi
[ -x "$BIN" ] || { echo "luxechaind not found: run make build or set BIN" >&2; exit 1; }

E18=000000000000000000
CFG="$LUXE_HOME/config"
die() { echo "Error: $*" >&2; exit 1; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
lc() { "$BIN" "$@" --home "$LUXE_HOME"; }
check_hash() {
  local file="$1" want="$2" got
  got="$(sha "$file")"
  [ "$got" = "$want" ] || die "SHA-256 mismatch for $file: got $got, expected $want. Do not continue; ask the coordinator."
}

cmd_init() {
  local moniker="${1:-}"
  [ -n "$moniker" ] || die "usage: init <moniker>"
  [ -e "$CFG/priv_validator_key.json" ] && die "$LUXE_HOME already has a validator key; refusing to overwrite it"
  lc init "$moniker" --chain-id "$CHAIN_ID" >/dev/null 2>&1
  lc config set client chain-id "$CHAIN_ID" >/dev/null
  lc config set client keyring-backend "$KEYRING" >/dev/null
  # A second copy of this node with the same key refuses to start instead of double-signing.
  python3 "$ROOT/scripts/lib/toml_set.py" "$CFG/config.toml" consensus double_sign_check_height 10
  # Testnets use their own EVM chain ID (58930) so their transactions can't be replayed on mainnet.
  case "$CHAIN_ID" in *testnet*) python3 "$ROOT/scripts/lib/toml_set.py" "$CFG/app.toml" evm evm-chain-id 58930 ;; esac
  chmod 700 "$CFG"
  echo "Creating operator key \"$KEY_NAME\" ($KEYRING keyring). WRITE DOWN the mnemonic and keep it offline."
  lc keys add "$KEY_NAME" --keyring-backend "$KEYRING"
  echo
  echo "Node ID:          $(lc comet show-node-id)"
  echo "Operator address: $(lc keys show "$KEY_NAME" -a --keyring-backend "$KEYRING")"
  echo "Back up offline:  $CFG/priv_validator_key.json (never run it on two machines at once)"
  echo "Next: send the operator address (not the mnemonic or any key file) to the coordinator."
}

cmd_gentx() {
  local pre="${1:-}" want="${2:-}" stake="${3:-}" ip="${4:-}" out
  [ -f "$pre" ] || die "usage: gentx <pre-genesis.json> <sha256> <self-stake LUXE> <public IP>"
  [[ "$stake" =~ ^[1-9][0-9]*$ ]] || die "self-stake must be a whole number of LUXE: $stake"
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || die "public IP must be an IPv4 address: $ip"
  [ -f "$CFG/priv_validator_key.json" ] || die "run init first"
  check_hash "$pre" "$want"
  cp "$pre" "$CFG/genesis.json"
  out="$LUXE_HOME/gentx-$(lc comet show-node-id).json"
  lc genesis gentx "$KEY_NAME" "${stake}${E18}aluxe" --chain-id "$CHAIN_ID" --keyring-backend "$KEYRING" \
    --moniker "$(python3 -c 'import sys,re;print(re.search(r"^moniker = \"(.*)\"",open(sys.argv[1]).read(),re.M).group(1))' "$CFG/config.toml")" \
    --commission-rate "${COMMISSION:-0.05}" --commission-max-rate 0.20 --commission-max-change-rate 0.01 \
    --website "${WEBSITE:-}" --security-contact "${SECURITY_CONTACT:-}" --details "${DETAILS:-}" \
    --ip "$ip" --p2p-port "$P2P_PORT" --gas-prices 10000000000aluxe --output-document "$out" >/dev/null 2>&1 \
    || die "gentx failed: is your operator address in the pre-genesis with at least $stake LUXE?"
  echo "Signed: $out"
  echo "Next: send that file to the coordinator, then wait for the final genesis.json."
}

cmd_finalize() {
  local gen="${1:-}" want="${2:-}" peers_file="${3:-}" self peers
  [ -f "$gen" ] && [ -f "$peers_file" ] || die "usage: finalize <genesis.json> <sha256> <peers.txt>"
  check_hash "$gen" "$want"
  cp "$gen" "$CFG/genesis.json"
  lc genesis validate-genesis >/dev/null 2>&1 || die "genesis failed validation"
  self="$(lc comet show-node-id)"
  grep -q "$self@" "$peers_file" || echo "Warning: your node ID $self is not in the peer list; was your gentx included?"
  peers="$(tr -d '\n' < "$peers_file" | tr ',' '\n' | grep -v "^$self@" | paste -sd, -)"
  python3 "$ROOT/scripts/lib/toml_set.py" "$CFG/config.toml" p2p persistent_peers "\"$peers\""
  echo "Genesis installed (SHA-256 $want). Peers: $(echo "$peers" | tr ',' '\n' | grep -c .)"
  echo "Running luxechaind doctor:"
  lc doctor || die "doctor reported FAIL: fix those before starting"
  echo "Ready. Start at the agreed time (see deploy/luxechaind.service)."
}

case "${1:-}" in
  init) shift; cmd_init "$@" ;;
  gentx) shift; cmd_gentx "$@" ;;
  finalize) shift; cmd_finalize "$@" ;;
  *) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
