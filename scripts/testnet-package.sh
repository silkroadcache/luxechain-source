#!/usr/bin/env bash
# Builds the package outside testnet validators download (docs/JOIN_TESTNET.md). Run on Linux
# (Intel/AMD), from a clean checkout, with Go, gcc and static glibc. Publishes nothing.
#   scripts/testnet-package.sh <genesis.json> <peers.txt> [output folder]
# COMMIT names the source version (default: git HEAD). BIN reuses a program that's already built.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"; cd "$ROOT"
GENESIS="${1:?genesis.json}"; PEERS="${2:?peers.txt}"; OUT="${3:-$ROOT/build/package}"
COMMIT="${COMMIT:-$(git rev-parse HEAD)}"
V=github.com/cosmos/cosmos-sdk/version
NAME=luxechain-testnet
D="$OUT/$NAME"
[ ! -e "$D" ] || { echo "$D already exists"; exit 1; }
mkdir -p "$D/licenses"
if [ -n "${BIN:-}" ]; then cp "$BIN" "$D/luxechaind"; else
  # Static, so it runs on any Linux whatever its glibc.
  CGO_ENABLED=1 go build -buildvcs=false -trimpath -tags netgo,osusergo -ldflags "-s -w -linkmode external -extldflags -static \
    -X $V.Name=luxechain -X $V.AppName=luxechaind -X $V.Version=testnet-1 -X $V.Commit=$COMMIT" -o "$D/luxechaind" ./cmd/luxechaind
fi
# shellcheck disable=SC2016  # the ${...} is text to find, not to expand
want="$(sed -n 's/^GENESIS_SHA256="${GENESIS_SHA256:-\([0-9a-f]*\)}"$/\1/p' scripts/testnet-join.sh)"
[ "$(sha256sum "$GENESIS" | cut -d' ' -f1)" = "$want" ] || { echo "genesis.json isn't the one testnet-join.sh expects"; exit 1; }
if grep -qE '@(127\.|10\.|192\.168\.|localhost)' "$PEERS"; then echo "peers.txt has a private address"; exit 1; fi
cp "$GENESIS" "$D/genesis.json"; cp "$PEERS" "$D/peers.txt"
cp scripts/testnet-join.sh "$D/"; cp docs/JOIN_TESTNET.md "$D/README.md"
cp deploy/testnet-join.service "$D/luxechaind.service"
# Licence texts of every library inside the program.
go list -deps -f '{{with .Module}}{{if not .Main}}{{if .Replace}}{{.Replace.Path}}@{{.Replace.Version}} {{.Replace.Dir}}{{else}}{{.Path}}@{{.Version}} {{.Dir}}{{end}}{{end}}{{end}}' ./cmd/luxechaind | sort -u | while read -r mod dir; do
  [ -n "$dir" ] || continue
  for f in "$dir"/LICEN[SC]E* "$dir"/COPYING* "$dir"/NOTICE*; do
    if [ -f "$f" ]; then install -m 644 "$f" "$D/licenses/$(echo "$mod" | tr '/' '_')__$(basename "$f")"; fi
  done
done
echo "Built from LuxeChain source version $COMMIT" > "$D/VERSION"
sums="$(cd "$D" && find . -type f | sort | xargs sha256sum)"
echo "$sums" > "$D/SHA256SUMS"
tar --sort=name --owner=0 --group=0 --numeric-owner --mtime='2026-12-26 00:00Z' -C "$OUT" -cf - "$NAME" | gzip -n > "$OUT/$NAME-linux-amd64.tar.gz"
(cd "$OUT" && sha256sum "$NAME-linux-amd64.tar.gz" | tee "$NAME-linux-amd64.tar.gz.sha256")
