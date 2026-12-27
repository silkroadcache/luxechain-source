#!/usr/bin/env bash
# End-to-end test of deploy/public-node/setup.sh on a disposable Ubuntu machine (CI).
# Runs a local validator on shifted ports, installs the public node with setup.sh (real
# apt, systemd, nginx), then checks every public endpoint through nginx, the rate limits,
# that nothing but P2P listens publicly, and that setup.sh can run again.
# DO NOT run on a machine you care about: it installs packages and system services.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
BIN="$ROOT/build/luxechaind"
VAL="$ROOT/.localnet"
WORK="$(mktemp -d)"
TOML="$ROOT/scripts/lib/toml_set.py"
pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*"; exit 1; }
[ "${CI:-}" = true ] || { echo "Refusing to run outside CI (set CI=true if you really mean it)."; exit 1; }

echo "Validator on shifted ports (+1000)"
"$ROOT/scripts/localnet.sh" --reset >/dev/null
C="$VAL/config/config.toml"; A="$VAL/config/app.toml"
python3 "$TOML" "$C" "" proxy_app '"tcp://127.0.0.1:27658"'
python3 "$TOML" "$C" rpc laddr '"tcp://127.0.0.1:27657"'
python3 "$TOML" "$C" rpc pprof_laddr '"localhost:7060"'
python3 "$TOML" "$C" p2p laddr '"tcp://127.0.0.1:27656"'
python3 "$TOML" "$C" p2p allow_duplicate_ip true
python3 "$TOML" "$C" p2p addr_book_strict false
python3 "$TOML" "$A" api address '"tcp://127.0.0.1:2317"'
python3 "$TOML" "$A" grpc address '"127.0.0.1:10090"'
python3 "$TOML" "$A" evm geth-metrics-address '"127.0.0.1:9100"'
python3 "$TOML" "$A" json-rpc address '"127.0.0.1:9545"'
python3 "$TOML" "$A" json-rpc ws-address '"127.0.0.1:9546"'
python3 "$TOML" "$A" json-rpc metrics-address '"127.0.0.1:7065"'
"$BIN" start --home "$VAL" > "$WORK/validator.log" 2>&1 &
for _ in $(seq 1 60); do curl -sf http://127.0.0.1:27657/status >/dev/null && break; sleep 1; done

echo "$("$BIN" comet show-node-id --home "$VAL")@127.0.0.1:27656" > "$WORK/peers.txt"
(umask 077; "$BIN" keys unsafe-export-eth-key treasury --keyring-backend test --home "$VAL" > "$WORK/faucet.key")
SHA="$(sha256sum "$VAL/config/genesis.json" | cut -d' ' -f1)"

echo "Running setup.sh"
run_setup() {
  sudo env GENESIS="$VAL/config/genesis.json" GENESIS_SHA256="$SHA" PEERS_FILE="$WORK/peers.txt" \
    DOMAIN=luxecoin.co CHAIN_ID=luxechain-local-1 BIN="$BIN" FAUCET_KEY_FILE="$WORK/faucet.key" SKIP_FIREWALL=1 WATCH_MIN_PEERS=1 \
    "$ROOT/deploy/public-node/setup.sh"
}
run_setup > "$WORK/setup.log" 2>&1 || { cat "$WORK/setup.log"; fail "setup.sh"; }
pass "setup.sh completed (packages, user, node, doctor, explorer, faucet, nginx, services)"
grep -q "cosmovisor run start" /etc/systemd/system/luxechaind.service || fail "node should run under Cosmovisor"
[ "$(readlink /usr/local/bin/luxechaind)" = /home/luxe/.luxechain/cosmovisor/current/bin/luxechaind ] || fail "luxechaind CLI should follow Cosmovisor's current binary"
sudo test -x /home/luxe/.luxechain/cosmovisor/genesis/bin/luxechaind || fail "Cosmovisor genesis binary missing"
grep -q "DAEMON_ALLOW_DOWNLOAD_BINARIES=false" /etc/systemd/system/luxechaind.service || fail "automatic binary downloads must be off"
pass "node runs under Cosmovisor (genesis binary in place, no automatic downloads)"

# Loopback peers need these two settings; real servers peer over public IPs and don't.
PC=/home/luxe/.luxechain/config/config.toml
sudo python3 "$TOML" "$PC" p2p allow_duplicate_ip true
sudo python3 "$TOML" "$PC" p2p addr_book_strict false
sudo systemctl restart luxechaind

height() { curl -s "$1/status" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["sync_info"]["latest_block_height"])' 2>/dev/null || echo 0; }
for _ in $(seq 1 90); do
  v=$(height http://127.0.0.1:27657); p=$(height http://127.0.0.1:26657)
  [ "$p" -ge 3 ] && [ $((v - p)) -le 2 ] && break
  sleep 1
done
[ "$p" -ge 3 ] || { sudo journalctl -u luxechaind --no-pager | tail -30; fail "public node not syncing (height $p, validator $v)"; }
pass "public node synced from the validator (height $p)"

for s in luxechaind luxe-explorer luxe-faucet nginx; do
  for _ in $(seq 1 30); do systemctl is-active --quiet "$s" && break; sleep 1; done
  systemctl is-active --quiet "$s" || { sudo journalctl -u "$s" --no-pager | tail -20; fail "$s not running"; }
done
for _ in $(seq 1 30); do curl -sf "http://127.0.0.1/config" -H "Host: testnet-faucet.luxecoin.co" >/dev/null && break; sleep 1; done
pass "luxechaind, luxe-explorer, luxe-faucet and nginx running under systemd"

systemctl is-active --quiet luxe-watch.timer || fail "luxe-watch.timer not active"
sudo systemctl start luxe-watch.service
sudo journalctl -u luxe-watch --no-pager | grep -q "all checks OK" \
  || { sudo journalctl -u luxe-watch --no-pager | tail -10; fail "node watcher did not report all checks OK"; }
[ "$(sudo stat -c %a /etc/luxe-watch.env)" = 600 ] || fail "/etc/luxe-watch.env should be readable by root only"
pass "node watcher installed, runs every minute and reports all checks OK"

H=http://127.0.0.1
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
eth() { curl -s "$H/" -H "Host: testnet-rpc.luxecoin.co" -H "CF-Connecting-IP: ${2:-198.51.100.1}" \
  -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":[]}"; }

[ "$(eth eth_chainId | python3 -c 'import sys,json;print(int(json.load(sys.stdin)["result"],16))')" = 5893 ] \
  || fail "eth_chainId through nginx"
pass "Ethereum JSON-RPC through nginx (chain ID 5893)"
[ "$(code "$H/" -H "Host: testnet-rpc.luxecoin.co")" = 403 ] || fail "GET on JSON-RPC should be refused"
[ "$(code "$H/other" -H "Host: testnet-rpc.luxecoin.co")" = 404 ] || fail "other paths on JSON-RPC should 404"
pass "JSON-RPC accepts only POST on /"
pre=$(curl -s -D - -o /dev/null -X OPTIONS "$H/" -H "Host: testnet-rpc.luxecoin.co" -H "Origin: https://example.org")
if ! echo "$pre" | grep -q "^HTTP/1.1 204" || ! echo "$pre" | grep -qi "^access-control-allow-origin: \*"; then
  echo "$pre"; fail "CORS preflight"
fi
pass "browser CORS preflight answered (wallets and dapps can call it)"
[ "$(eth personal_listAccounts | python3 -c 'import sys,json;print("error" in json.load(sys.stdin))')" = True ] \
  || fail "personal namespace should be off"
pass "personal_* namespace not available"
ws=$(code --http1.1 --max-time 3 "$H/ws" -H "Host: testnet-rpc.luxecoin.co" -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" || true)
if [ "$ws" != 101 ]; then
  direct=$(code --http1.1 --max-time 3 http://127.0.0.1:8546/ -H "Connection: Upgrade" -H "Upgrade: websocket" \
    -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" || true)
  sudo tail -5 /var/log/nginx/error.log || true
  fail "WebSocket upgrade on /ws: got '$ws' through nginx, '$direct' direct to the node"
fi
pass "Ethereum WebSocket upgrades on /ws"

net=$(curl -s "$H/status" -H "Host: testnet-cosmos-rpc.luxecoin.co" | python3 -c 'import sys,json;print(json.load(sys.stdin)["result"]["node_info"]["network"])')
[ "$net" = luxechain-local-1 ] || fail "CometBFT RPC through nginx"
pass "CometBFT RPC through nginx"
curl -s "$H/cosmos/bank/v1beta1/supply" -H "Host: testnet-api.luxecoin.co" | grep -q aluxe || fail "REST through nginx"
pass "Cosmos REST through nginx"
# Retry briefly; on failure show what came back and the explorer's own log.
explorer_ok=0
for _ in $(seq 1 10); do
  curl -s -o "$WORK/explorer.html" -w '%{http_code}' "$H/" -H "Host: testnet-explorer.luxecoin.co" > "$WORK/explorer.code" || true
  if grep -qi "<html" "$WORK/explorer.html"; then explorer_ok=1; break; fi
  sleep 1
done
if [ "$explorer_ok" != 1 ]; then
  echo "HTTP $(cat "$WORK/explorer.code"): $(head -c 300 "$WORK/explorer.html")"
  sudo journalctl -u luxe-explorer --no-pager | tail -20
  fail "explorer through nginx"
fi
pass "explorer through nginx"
[ "$(code "$H/" -H "Host: unknown.example")" = 404 ] || fail "unknown host should 404"
pass "unknown hostnames get 404"

TO=0x$(openssl rand -hex 20)
r=$(curl -s "$H/claim" -H "Host: testnet-faucet.luxecoin.co" -H "CF-Connecting-IP: 203.0.113.7" \
  -H 'Content-Type: application/json' -d "{\"address\":\"$TO\"}")
echo "$r" | grep -q '"ok":true' || fail "faucet claim through nginx: $r"
bal=0
for _ in $(seq 1 20); do
  bal=$(curl -s "$H/" -H "Host: testnet-rpc.luxecoin.co" -H 'Content-Type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"eth_getBalance\",\"params\":[\"$TO\",\"latest\"]}" \
    | python3 -c 'import sys,json;print(int(json.load(sys.stdin)["result"],16))')
  [ "$bal" != 0 ] && break; sleep 1
done
[ "$bal" = 10000000000000000000 ] || fail "faucet recipient balance $bal"
pass "faucet claim through nginx, relayed by the public node and mined by the validator"

seq 1 150 | xargs -P 15 -I{} curl -s -o /dev/null -w '%{http_code}\n' "$H/" -H "Host: testnet-rpc.luxecoin.co" \
  -H "CF-Connecting-IP: 198.51.100.99" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' > "$WORK/burst.txt"
n429=$(grep -c '^429$' "$WORK/burst.txt" || true)
[ "$n429" -gt 0 ] || fail "no rate limiting after 150 rapid requests"
pass "rate limit: $n429 of 150 rapid requests from one IP got 429"
[ "$(eth eth_blockNumber 198.51.100.200 | grep -c result)" = 1 ] || fail "another IP should not be limited"
pass "other visitors unaffected by one IP's limit"

listen=$(ss -ltnH | awk '{print $4}')
for port in 80 1317 3001 3002 8545 8546 9090 26657 26658; do
  if echo "$listen" | grep -E ":$port\$" | grep -vqE '^(127\.0\.0\.1|\[::1\]|\[::ffff:127\.0\.0\.1\]):'; then
    echo "$listen"; fail "port $port listens on a public address"
  fi
done
echo "$listen" | grep -qE '^(0\.0\.0\.0|\*|\[::\]):26656$' || { echo "$listen"; fail "P2P 26656 should listen publicly"; }
pass "only P2P (26656) listens publicly; nginx and all services are on 127.0.0.1"

run_setup > "$WORK/setup2.log" 2>&1 || { cat "$WORK/setup2.log"; fail "second setup.sh run"; }
for s in luxechaind luxe-explorer luxe-faucet nginx; do
  for _ in $(seq 1 30); do systemctl is-active --quiet "$s" && break; sleep 1; done
  systemctl is-active --quiet "$s" || fail "$s down after re-run"
done
# The re-run restarts the node; wait for its RPC before reading the height.
h2=0
for _ in $(seq 1 60); do h2=$(height http://127.0.0.1:26657); [ "$h2" -gt 0 ] && break; sleep 1; done
[ "$h2" -ge "$p" ] || fail "node lost its data on re-run (height $h2, was $p)"
sudo cmp -s "$BIN" /home/luxe/.luxechain/cosmovisor/genesis/bin/luxechaind || fail "re-run changed the Cosmovisor binary"
pass "setup.sh runs again cleanly and keeps the node's data"
echo "Public node test passed."
