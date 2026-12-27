#!/usr/bin/env bash
# Starts all testnet validators (or just the ones listed): scripts/testnet-start.sh [i ...]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; NET="$ROOT/.testnet"
[ -f "$NET/size" ] || { echo "No testnet. Run scripts/testnet.sh first."; exit 1; }
N=$(cat "$NET/size"); IDS=("$@")
if [ ${#IDS[@]} -eq 0 ]; then for ((i = 0; i < N; i++)); do IDS+=("$i"); done; fi
for i in "${IDS[@]}"; do
  pidf="$NET/node$i.pid"
  if [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then echo "validator$i already running"; continue; fi
  nohup "$ROOT/build/luxechaind" start --home "$NET/node$i" >>"$NET/node$i.log" 2>&1 &
  echo $! > "$pidf"; echo "validator$i started (pid $!, log .testnet/node$i.log)"
done
