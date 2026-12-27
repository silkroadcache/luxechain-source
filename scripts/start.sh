#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
exec "$ROOT/build/luxechaind" start --home "$ROOT/.localnet" "$@"
