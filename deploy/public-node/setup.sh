#!/usr/bin/env bash
# Turns a fresh Ubuntu 22.04/24.04 server into LuxeChain's public testnet endpoints:
# a non-validator node, the explorer, the faucet, nginx with rate limits, a firewall and
# (optionally) a Cloudflare Tunnel. Safe to run again. See deploy/public-node/README.md.
#
# Run from a checkout of the LuxeChain repo, as root:
#   sudo GENESIS=genesis.json GENESIS_SHA256=<sha> PEERS_FILE=peers.txt DOMAIN=luxecoin.co \
#        deploy/public-node/setup.sh
#
# Required: GENESIS, GENESIS_SHA256, PEERS_FILE, DOMAIN
# Optional: CHAIN_ID (luxechain-testnet-1), PREFIX (testnet-), BIN (build/luxechaind),
#   FAUCET_KEY_FILE (file holding the faucet's private key; no faucet without it),
#   TUNNEL_TOKEN (Cloudflare Tunnel token; read from the environment, never written to disk by us),
#   SKIP_FIREWALL=1 (don't touch ufw), MONIKER (public-rpc)
#   SENTRY_PRIVATE_PEER (node ID of a validator on this machine to shield),
#   ALERT_URL (Discord/Slack webhook or ntfy topic for the node watcher; kept in /etc/luxe-watch.env, mode 600),
#   WATCH_MIN_PEERS (alert below this many peers, default 2)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/deploy/public-node"
CHAIN_ID="${CHAIN_ID:-luxechain-testnet-1}"
PREFIX="${PREFIX:-testnet-}"
BIN="${BIN:-$ROOT/build/luxechaind}"
# Cosmovisor (make cosmovisor) runs the node and swaps binaries at governance-approved upgrade
# heights (docs/UPGRADES.md). Used whenever this binary exists; without it the node runs directly.
COSMOVISOR_BIN="${COSMOVISOR_BIN:-$ROOT/build/cosmovisor}"
USE_CV=0; [ -x "$COSMOVISOR_BIN" ] && USE_CV=1
MONIKER="${MONIKER:-public-rpc}"
USER_NAME=luxe
LUXE_HOME="/home/$USER_NAME/.luxechain"
OPT=/opt/luxechain

die() { echo "Error: $*" >&2; exit 1; }
step() { echo; echo "==> $*"; }
as_luxe() { runuser -u "$USER_NAME" -- "$@"; }
toml() { python3 "$ROOT/scripts/lib/toml_set.py" "$@"; }

[ "$(id -u)" = 0 ] || die "run as root (sudo)"
# shellcheck source=/dev/null
[ -f /etc/os-release ] && . /etc/os-release
case "${ID:-}" in ubuntu|debian) ;; *) die "this script supports Ubuntu and Debian only" ;; esac
for v in GENESIS GENESIS_SHA256 PEERS_FILE DOMAIN; do [ -n "${!v:-}" ] || die "set $v"; done
[ -f "$GENESIS" ] || die "genesis not found: $GENESIS"
[ -f "$PEERS_FILE" ] || die "peers file not found: $PEERS_FILE"
[ -x "$BIN" ] || die "luxechaind not found at $BIN (run make build, or set BIN)"
[[ "$DOMAIN" =~ ^[a-z0-9.-]+$ ]] || die "DOMAIN must be a plain domain like luxecoin.co"
[[ "$PREFIX" =~ ^[a-z0-9-]*$ ]] || die "PREFIX may contain only a-z, 0-9 and -"
got="$(sha256sum "$GENESIS" | cut -d' ' -f1)"
[ "$got" = "$GENESIS_SHA256" ] || die "genesis SHA-256 is $got, expected $GENESIS_SHA256"
if [ -n "${FAUCET_KEY_FILE:-}" ]; then [ -f "$FAUCET_KEY_FILE" ] || die "faucet key not found: $FAUCET_KEY_FILE"; fi

# One level below the domain, so Cloudflare's free certificate (*.luxecoin.co) covers them all.
ETH_HOST="${PREFIX}rpc.$DOMAIN"
COSMOS_RPC_HOST="${PREFIX}cosmos-rpc.$DOMAIN"
API_HOST="${PREFIX}api.$DOMAIN"
EXPLORER_HOST="${PREFIX}explorer.$DOMAIN"
FAUCET_HOST="${PREFIX}faucet.$DOMAIN"

step "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 update -qq
apt-get -o DPkg::Lock::Timeout=600 install -y -qq nginx nodejs npm python3 curl ca-certificates >/dev/null
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 18 ] || die "Node.js 18+ needed, found $(node -v)"

step "User and binary"
id "$USER_NAME" >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin "$USER_NAME"
if [ "$USE_CV" = 1 ]; then install -m 0755 "$COSMOVISOR_BIN" /usr/local/bin/cosmovisor; fi
if [ "$USE_CV" = 1 ] && [ -e "$LUXE_HOME/cosmovisor/current" ]; then
  # Cosmovisor already runs this node: the live binary changes only through an upgrade.
  echo "Cosmovisor manages luxechaind here; leaving the running binary alone (see docs/UPGRADES.md)."
else
  rm -f /usr/local/bin/luxechaind
  install -m 0755 "$BIN" /usr/local/bin/luxechaind
fi

step "Node ($CHAIN_ID)"
if [ ! -f "$LUXE_HOME/config/config.toml" ]; then
  as_luxe luxechaind init "$MONIKER" --chain-id "$CHAIN_ID" --home "$LUXE_HOME" >/dev/null 2>&1
fi
install -o "$USER_NAME" -g "$USER_NAME" -m 0644 "$GENESIS" "$LUXE_HOME/config/genesis.json"
as_luxe luxechaind config set client chain-id "$CHAIN_ID" --home "$LUXE_HOME" >/dev/null
C="$LUXE_HOME/config/config.toml"; A="$LUXE_HOME/config/app.toml"
self="$(as_luxe luxechaind comet show-node-id --home "$LUXE_HOME")"
peers="$(tr -d ' \n' < "$PEERS_FILE" | tr ',' '\n' | grep -v "^$self@" | paste -sd, -)"
[ -n "$peers" ] || die "no peers in $PEERS_FILE"
toml "$C" p2p persistent_peers "\"$peers\""
toml "$C" p2p laddr '"tcp://0.0.0.0:26656"'
if [ -n "${SENTRY_PRIVATE_PEER:-}" ]; then
  # Sentry for a validator on this same machine: never share its address,
  # always keep the connection, and accept a peer on 127.0.0.1.
  [[ "$SENTRY_PRIVATE_PEER" =~ ^[0-9a-f]{40}$ ]] || die "SENTRY_PRIVATE_PEER must be a node ID"
  toml "$C" p2p private_peer_ids "\"$SENTRY_PRIVATE_PEER\""
  toml "$C" p2p unconditional_peer_ids "\"$SENTRY_PRIVATE_PEER\""
  toml "$C" p2p allow_duplicate_ip true
  toml "$C" p2p addr_book_strict false
fi
toml "$C" rpc laddr '"tcp://127.0.0.1:26657"'
toml "$C" "" proxy_app '"tcp://127.0.0.1:26658"'
case "$CHAIN_ID" in *testnet*) EVM_CHAIN_ID=58930 ;; *) EVM_CHAIN_ID=5893 ;; esac   # testnets get their own EVM chain ID
toml "$A" evm evm-chain-id "$EVM_CHAIN_ID"
toml "$A" api enable true
toml "$A" api address '"tcp://127.0.0.1:1317"'
toml "$A" grpc address '"127.0.0.1:9090"'
toml "$A" json-rpc enable true
toml "$A" json-rpc address '"127.0.0.1:8545"'
toml "$A" json-rpc ws-address '"127.0.0.1:8546"'
toml "$A" json-rpc api '"eth,net,web3"'
chown -R "$USER_NAME:$USER_NAME" "$LUXE_HOME"
as_luxe luxechaind doctor --home "$LUXE_HOME" || die "luxechaind doctor reported FAIL"
if [ "$USE_CV" = 1 ]; then
  if [ ! -e "$LUXE_HOME/cosmovisor/current" ]; then
    as_luxe env DAEMON_NAME=luxechaind DAEMON_HOME="$LUXE_HOME" cosmovisor init /usr/local/bin/luxechaind >/dev/null
  fi
  # The command-line tool always follows the binary Cosmovisor is running.
  ln -sfn "$LUXE_HOME/cosmovisor/current/bin/luxechaind" /usr/local/bin/luxechaind
  install -m 0644 "$ROOT/deploy/luxechaind-cosmovisor.service" /etc/systemd/system/luxechaind.service
else
  echo "Note: no Cosmovisor binary at $COSMOVISOR_BIN (make cosmovisor): upgrades will need a manual binary swap."
  install -m 0644 "$ROOT/deploy/luxechaind.service" /etc/systemd/system/luxechaind.service
fi

step "Explorer and faucet"
mkdir -p "$OPT"
rm -rf "$OPT/explorer" "$OPT/faucet.new"
cp -R "$ROOT/explorer" "$OPT/explorer"
mkdir -p "$OPT/faucet.new"
cp -R "$ROOT/faucet/server.js" "$ROOT/faucet/public" "$ROOT/faucet/package.json" "$ROOT/faucet/package-lock.json" "$OPT/faucet.new/"
(cd "$OPT/faucet.new" && npm ci --omit=dev --no-audit --no-fund --silent)
rm -rf "$OPT/faucet"; mv "$OPT/faucet.new" "$OPT/faucet"
chown -R root:root "$OPT"
install -m 0644 "$HERE/luxe-explorer.service" /etc/systemd/system/luxe-explorer.service
rm -rf "$OPT/monitor"; cp -R "$ROOT/monitor" "$OPT/monitor"; chown -R root:root "$OPT/monitor"
install -m 0644 "$ROOT/deploy/monitoring/luxe-watch.service" /etc/systemd/system/luxe-watch.service
install -m 0644 "$ROOT/deploy/monitoring/luxe-watch.timer" /etc/systemd/system/luxe-watch.timer
# The watcher's settings, including the alert URL (a secret), readable by root only. systemd reads it.
install -m 0600 /dev/null /etc/luxe-watch.env.new
{ [ -n "${ALERT_URL:-}" ] && echo "ALERT_URL=$ALERT_URL"; echo "MIN_PEERS=${WATCH_MIN_PEERS:-2}"; } > /etc/luxe-watch.env.new
mv /etc/luxe-watch.env.new /etc/luxe-watch.env
if [ -n "${FAUCET_KEY_FILE:-}" ]; then
  install -d -o "$USER_NAME" -g "$USER_NAME" -m 0700 /var/lib/luxe-faucet
  install -o "$USER_NAME" -g "$USER_NAME" -m 0600 "$FAUCET_KEY_FILE" /var/lib/luxe-faucet/key
  install -m 0644 "$HERE/luxe-faucet.service" /etc/systemd/system/luxe-faucet.service
fi

step "nginx"
install -m 0644 "$HERE/luxechain-cors.conf" /etc/nginx/luxechain-cors.conf
sed -e "s/__ETH_HOST__/$ETH_HOST/" -e "s/__COSMOS_RPC_HOST__/$COSMOS_RPC_HOST/" -e "s/__API_HOST__/$API_HOST/" \
    -e "s/__EXPLORER_HOST__/$EXPLORER_HOST/" -e "s/__FAUCET_HOST__/$FAUCET_HOST/" \
    "$HERE/nginx.conf.template" > /etc/nginx/sites-available/luxechain
ln -sf /etc/nginx/sites-available/luxechain /etc/nginx/sites-enabled/luxechain
rm -f /etc/nginx/sites-enabled/default
# nginx's stock config also listens on 0.0.0.0:80 via the default site, removed above.
nginx -t
systemctl enable --now nginx >/dev/null 2>&1
systemctl restart nginx   # restart, not reload: a reload cannot rebind from 0.0.0.0:80 (the Debian default site) to 127.0.0.1:80

step "Services"
systemctl daemon-reload
systemctl enable --now luxechaind luxe-explorer >/dev/null 2>&1
systemctl enable --now luxe-watch.timer >/dev/null 2>&1
systemctl restart luxechaind luxe-explorer
if [ -n "${FAUCET_KEY_FILE:-}" ]; then systemctl enable --now luxe-faucet >/dev/null 2>&1; systemctl restart luxe-faucet; fi

if [ "${SKIP_FIREWALL:-0}" != 1 ]; then
  step "Firewall: only SSH and P2P (26656) open"
  apt-get -o DPkg::Lock::Timeout=600 install -y -qq ufw >/dev/null
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw allow OpenSSH >/dev/null
  ufw allow 26656/tcp >/dev/null
  ufw --force enable >/dev/null
fi

if [ -n "${TUNNEL_TOKEN:-}" ]; then
  step "Cloudflare Tunnel"
  if ! command -v cloudflared >/dev/null; then
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
    echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
      > /etc/apt/sources.list.d/cloudflared.list
    apt-get -o DPkg::Lock::Timeout=600 update -qq && apt-get -o DPkg::Lock::Timeout=600 install -y -qq cloudflared >/dev/null
  fi
  systemctl is-active --quiet cloudflared || cloudflared service install "$TUNNEL_TOKEN" >/dev/null
fi

echo
echo "Done. Public node $self is syncing $CHAIN_ID."
echo "In the Cloudflare Tunnel, route each hostname to http://localhost:80:"
for h in "$ETH_HOST" "$COSMOS_RPC_HOST" "$API_HOST" "$EXPLORER_HOST" "$FAUCET_HOST"; do echo "  https://$h"; done
echo "Check: systemctl status luxechaind luxe-explorer${FAUCET_KEY_FILE:+ luxe-faucet} nginx"
echo "Watcher: journalctl -u luxe-watch -n 5${ALERT_URL:+ (alerts go to your ALERT_URL)}"
