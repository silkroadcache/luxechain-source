#!/usr/bin/env bash
# Genesis ceremony, coordinator side. Validators run scripts/validator-join.sh.
# See docs/VALIDATOR_ONBOARDING.md for the whole timeline.
#
#   genesis-coordinator.sh init
#   genesis-coordinator.sh add-account <luxe1...> <whole LUXE>     (once per validator / grant)
#   genesis-coordinator.sh pregenesis <treasury luxe1...>           -> pre-genesis.json + .sha256
#   genesis-coordinator.sh collect <dir with gentx-*.json>          -> genesis.json + .sha256 + peers.txt
#
# Environment: CEREMONY (work dir, default ./ceremony), CHAIN_ID (default luxechain-testnet-1),
# PROFILE (testnet|mainnet, default testnet), BIN (default build/luxechaind or luxechaind on PATH).
# The total supply is always exactly 1,000,000,000 LUXE: the treasury gets whatever the
# other accounts don't, and collect refuses a genesis whose supply differs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CEREMONY="${CEREMONY:-$PWD/ceremony}"
CHAIN_ID="${CHAIN_ID:-luxechain-testnet-1}"
PROFILE="${PROFILE:-testnet}"
if [ -z "${BIN:-}" ]; then
  if [ -x "$ROOT/build/luxechaind" ]; then BIN="$ROOT/build/luxechaind"; else BIN="$(command -v luxechaind || true)"; fi
fi
[ -x "$BIN" ] || { echo "luxechaind not found: run make build or set BIN" >&2; exit 1; }

HOME_DIR="$CEREMONY/home"
ACCOUNTS="$CEREMONY/accounts.tsv"
GEN="$HOME_DIR/config/genesis.json"
E18=000000000000000000
TOTAL_LUXE=1000000000

die() { echo "Error: $*" >&2; exit 1; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
lc() { "$BIN" "$@" --home "$HOME_DIR"; }
is_addr() { [[ "$1" =~ ^luxe1[02-9ac-hj-np-z]{38}$ ]]; }

cmd_init() {
  [ -e "$CEREMONY" ] && die "$CEREMONY already exists"
  mkdir -p "$CEREMONY"
  lc init coordinator --chain-id "$CHAIN_ID" >/dev/null 2>&1
  : > "$ACCOUNTS"
  echo "Ceremony for $CHAIN_ID started in $CEREMONY (profile: $PROFILE)."
  echo "Next: collect each validator's luxe1... address, then run add-account for each."
}

cmd_add_account() {
  local addr="${1:-}" luxe="${2:-}"
  is_addr "$addr" || die "not a luxe1 address: $addr"
  [[ "$luxe" =~ ^[1-9][0-9]*$ ]] || die "amount must be a whole number of LUXE: $luxe"
  [ -f "$ACCOUNTS" ] || die "run init first"
  grep -q "^$addr	" "$ACCOUNTS" && die "$addr is already listed"
  printf '%s\t%s\n' "$addr" "$luxe" >> "$ACCOUNTS"
  echo "Added $addr with $luxe LUXE ($(wc -l < "$ACCOUNTS" | tr -d ' ') accounts)."
}

cmd_pregenesis() {
  local treasury="${1:-}" used=0 addr luxe
  is_addr "$treasury" || die "not a luxe1 treasury address: $treasury"
  [ -s "$ACCOUNTS" ] || die "no accounts yet: run add-account first"
  grep -q "^$treasury	" "$ACCOUNTS" && die "the treasury must not also be in the account list"
  [ -f "$CEREMONY/pre-genesis.json" ] && die "pre-genesis.json already exists; start a new ceremony to change accounts"
  while IFS=$'\t' read -r addr luxe; do
    lc genesis add-genesis-account "$addr" "${luxe}${E18}aluxe" >/dev/null
    used=$((used + luxe))
  done < "$ACCOUNTS"
  [ "$used" -lt "$TOTAL_LUXE" ] || die "accounts hold $used LUXE, nothing left for the treasury"
  lc genesis add-genesis-account "$treasury" "$((TOTAL_LUXE - used))${E18}aluxe" >/dev/null

  python3 - "$GEN" "$PROFILE" <<'PY'
import json, sys
path, profile = sys.argv[1:3]
g = json.load(open(path))
gov = g["app_state"]["gov"]["params"]
if profile == "testnet":
    # Public testnet: proposals finish in a day so upgrades can be practised.
    # Slashing keeps the production defaults (10000-block window, 600s jail).
    gov["voting_period"] = "86400s"
    gov["expedited_voting_period"] = "21600s"
    gov["max_deposit_period"] = "86400s"
elif profile != "mainnet":
    sys.exit(f"unknown PROFILE {profile} (testnet or mainnet)")
json.dump(g, open(path, "w"), indent=2)
PY
  cp "$GEN" "$CEREMONY/pre-genesis.json"
  sha "$CEREMONY/pre-genesis.json" > "$CEREMONY/pre-genesis.json.sha256"
  echo "Wrote $CEREMONY/pre-genesis.json"
  echo "SHA-256: $(cat "$CEREMONY/pre-genesis.json.sha256")"
  echo "Treasury $treasury gets $((TOTAL_LUXE - used)) LUXE."
  echo "Next: send pre-genesis.json and its SHA-256 to every validator; collect their gentx files."
}

cmd_collect() {
  local dir="${1:-}"
  [ -d "$dir" ] || die "gentx directory not found: $dir"
  [ -f "$CEREMONY/pre-genesis.json" ] || die "run pregenesis first"
  ls "$dir"/*.json >/dev/null 2>&1 || die "no .json gentx files in $dir"
  # Start from the published pre-genesis so nothing changed since validators signed against it.
  cp "$CEREMONY/pre-genesis.json" "$GEN"
  rm -rf "$HOME_DIR/config/gentx"; mkdir -p "$HOME_DIR/config/gentx"
  cp "$dir"/*.json "$HOME_DIR/config/gentx/"
  lc genesis collect-gentxs >/dev/null 2>"$CEREMONY/collect.log" || { cat "$CEREMONY/collect.log" >&2; die "collect-gentxs failed"; }
  lc genesis validate-genesis >/dev/null 2>"$CEREMONY/validate.log" || { cat "$CEREMONY/validate.log" >&2; die "genesis failed validation"; }

  python3 - "$GEN" "$CEREMONY/peers.txt" "$TOTAL_LUXE" <<'PY'
import json, sys
path, peers_out, total = sys.argv[1], sys.argv[2], int(sys.argv[3]) * 10**18
g = json.load(open(path))
bank = g["app_state"]["bank"]
held = sum(int(c["amount"]) for b in bank["balances"] for c in b["coins"] if c["denom"] == "aluxe")
if held != total:
    sys.exit(f"supply check failed: balances hold {held} aluxe, expected {total}")
for s in bank.get("supply", []):
    if s["denom"] == "aluxe" and int(s["amount"]) != total:
        sys.exit(f"supply check failed: supply field is {s['amount']}")
txs = g["app_state"]["genutil"]["gen_txs"]
memos = [t["body"]["memo"] for t in txs]
bad = [m for m in memos if "@" not in m]
if bad:
    sys.exit(f"gentx without a node-id@ip:port memo: {bad}")
open(peers_out, "w").write(",".join(memos) + "\n")
print(f"Supply check: {held // 10**18:,} LUXE. Validators: {len(txs)}.")
PY
  cp "$GEN" "$CEREMONY/genesis.json"
  sha "$CEREMONY/genesis.json" > "$CEREMONY/genesis.json.sha256"
  echo "Wrote $CEREMONY/genesis.json"
  echo "SHA-256: $(cat "$CEREMONY/genesis.json.sha256")"
  echo "Peers:   $CEREMONY/peers.txt"
  echo "Next: publish genesis.json, its SHA-256 and peers.txt; agree a start time with all validators."
}

case "${1:-}" in
  init) cmd_init ;;
  add-account) shift; cmd_add_account "$@" ;;
  pregenesis) shift; cmd_pregenesis "$@" ;;
  collect) shift; cmd_collect "$@" ;;
  *) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 1 ;;
esac
