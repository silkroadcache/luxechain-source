# Public testnet node

One script turns a fresh Ubuntu 22.04/24.04 server into LuxeChain's public testnet endpoints:

| Hostname (with `DOMAIN=luxecoin.co`) | What | For |
|---|---|---|
| `testnet-rpc.luxecoin.co` | Ethereum JSON-RPC (`/`), WebSocket (`/ws`) | MetaMask, ethers, Hardhat |
| `testnet-cosmos-rpc.luxecoin.co` | CometBFT RPC | Keplr, cosmjs, relayers |
| `testnet-api.luxecoin.co` | Cosmos REST | Keplr, cosmjs |
| `testnet-explorer.luxecoin.co` | Explorer | Everyone |
| `testnet-faucet.luxecoin.co` | Faucet | Everyone |

The names sit one level below the domain, so Cloudflare's free certificate covers them.

## How it's put together

```
visitor ─HTTPS─> Cloudflare ─tunnel─> cloudflared ─> nginx 127.0.0.1:80 ─> node / explorer / faucet (127.0.0.1)
other validators ─P2P 26656─> node
```

- **No web ports are open on the server.** The public reaches it only through Cloudflare Tunnel,
  which also provides HTTPS and DDoS protection. The firewall allows SSH and P2P (26656) only.
- **nginx** routes by hostname and limits each visitor (by Cloudflare's `CF-Connecting-IP`):
  RPC 20 requests/s (burst 40), explorer and faucet pages 10/s, faucet claims 6/minute, and
  20 connections at once. Over the limit gets HTTP 429. JSON-RPC accepts only `POST /`.
- **The node is not a validator** and holds no validator stake. JSON-RPC serves only the
  `eth`, `net` and `web3` namespaces. `luxechaind doctor` must pass, or setup stops.
- The explorer and faucet run as the unprivileged `luxe` user with systemd sandboxing.

## Upgrades and alerts

- **Cosmovisor** runs the node when `build/cosmovisor` exists (`make cosmovisor`), so
  governance-approved upgrades swap the binary at the agreed height ([docs/UPGRADES.md](../../docs/UPGRADES.md)).
- **Node watcher** (`luxe-watch.timer`) checks the node every minute: blocks, peers, supply,
  danger events, disk. Set `ALERT_URL` (Discord/Slack webhook or ntfy topic) when running
  setup.sh to get alerts ([deploy/monitoring/README.md](../monitoring/README.md)).

## Steps

1. **Server:** 4+ cores, 16 GB RAM, 500 GB SSD, Ubuntu 24.04. Add your SSH key; don't use passwords.
2. **Tunnel:** Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel
   (Cloudflared). Copy the token it shows. Under **Public hostnames**, add the five hostnames
   above, each with service `HTTP` → `localhost:80`.
3. **Faucet key:** create a fresh key for the faucet only, and fund it from the testnet treasury
   after launch. Put its private key in a file with `chmod 600`.
4. **On the server:**
   ```bash
   git clone <LuxeChain repo> && cd LuxeChain && make build   # or copy a built luxechaind to build/
   read -rs TUNNEL_TOKEN && export TUNNEL_TOKEN                  # paste the token; it isn't shown or saved in history
   sudo -E GENESIS=genesis.json GENESIS_SHA256=<published sha> PEERS_FILE=peers.txt \
        DOMAIN=luxecoin.co FAUCET_KEY_FILE=/root/faucet.key deploy/public-node/setup.sh
   ```
   It is safe to run again (for example after `git pull` to update the explorer or faucet). The
   node's data is kept.
5. **Check:** `systemctl status luxechaind luxe-explorer luxe-faucet nginx cloudflared`, then open
   `https://testnet-explorer.luxecoin.co`.

## Tested

`deploy/public-node/ci-test.sh` runs in CI on a fresh Ubuntu 24.04 machine. It starts a
validator, runs `setup.sh` for real (apt, systemd, nginx), and checks:
- the node syncs;
- every hostname works through nginx: JSON-RPC, WebSocket, CORS, CometBFT RPC, REST, explorer, faucet;
- a faucet claim is relayed and mined;
- bursts from one IP are rate-limited while other visitors are not;
- `personal_*` is off;
- nothing but P2P listens on a public address;
- a second run of `setup.sh` keeps the node's data.

The Cloudflare Tunnel step is the one part CI can't run.
