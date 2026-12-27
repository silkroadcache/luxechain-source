#!/usr/bin/env bash
# Stops all testnet validators (or just the ones listed): scripts/testnet-stop.sh [i ...]
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; NET="$ROOT/.testnet"
[ -f "$NET/size" ] || exit 0
N=$(cat "$NET/size"); IDS=("$@")
if [ ${#IDS[@]} -eq 0 ]; then for ((i = 0; i < N; i++)); do IDS+=("$i"); done; fi
for i in "${IDS[@]}"; do
  pidf="$NET/node$i.pid"
  if [ -f "$pidf" ] && kill -0 "$(cat "$pidf")" 2>/dev/null; then
    kill "$(cat "$pidf")"; for _ in $(seq 1 20); do kill -0 "$(cat "$pidf")" 2>/dev/null || break; sleep 0.5; done
    echo "validator$i stopped"
  fi
  rm -f "$pidf"
done
