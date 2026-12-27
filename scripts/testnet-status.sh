#!/usr/bin/env bash
# Shows each node's height and peers, and the on-chain validator set.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; NET="$ROOT/.testnet"; BIN="$ROOT/build/luxechaind"
[ -f "$NET/size" ] || { echo "No testnet."; exit 1; }
N=$(cat "$NET/size")
printf "%-12s %-8s %-8s %-6s\n" NODE STATUS HEIGHT PEERS
for i in $(seq 0 $((N-1))); do
  rpc="http://127.0.0.1:$((26657 + i*100))"
  st=$(curl -s --max-time 2 "$rpc/status" 2>/dev/null || true)
  if [ -z "$st" ]; then printf "%-12s %-8s\n" "validator$i" down; continue; fi
  h=$(echo "$st" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])')
  p=$(curl -s --max-time 2 "$rpc/net_info" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["n_peers"])')
  printf "%-12s %-8s %-8s %-6s\n" "validator$i" up "$h" "$p"
done
for i in $(seq 0 $((N-1))); do
  node="tcp://127.0.0.1:$((26657 + i*100))"
  out=$("$BIN" q staking validators --node "$node" -o json 2>/dev/null) || continue
  echo; echo "$out" | python3 -c '
import sys, json
vals = json.load(sys.stdin)["validators"]
for v in sorted(vals, key=lambda v: v["description"]["moniker"]):
    name = v["description"]["moniker"]; status = v["status"].replace("BOND_STATUS_", "")
    jailed = str(v.get("jailed", False)); stake = int(v["tokens"]) // 10**18
    print("%-12s %-10s jailed=%-6s stake=%s LUXE" % (name, status, jailed, format(stake, ",")))'
  break
done
