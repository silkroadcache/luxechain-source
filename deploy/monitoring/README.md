# Monitoring a LuxeChain node

`monitor/node-watch.js` checks a node every minute and sends an alert when something starts
going wrong, and again when it recovers. It never repeats the same alert while a problem lasts.

| Check | Alert when |
|---|---|
| Node answering | its RPC doesn't respond |
| New blocks | no new block for `STALL_SECONDS` (default 60) |
| Synced | the node is still catching up |
| Peers | fewer than `MIN_PEERS` (default 2) |
| Signing (validators only) | the validator (`VALIDATOR_ADDR`) missed more than `MISSED_MAX` (default 5) of the last 20 blocks, well before it would be jailed |
| Supply | total supply isn't exactly 1,000,000,000 LUXE |
| Danger events | a block contains `luxe_supply_cap_exceeded` or `luxe_native_erc20_stranded` |
| Disk | less than `DISK_MIN_FREE_PCT` (default 10%) free |

Alerts go to `ALERT_URL`: a Discord webhook, a Slack incoming webhook, or an ntfy topic
(`https://ntfy.sh/<a-long-random-topic>`, which pushes to your phone with the ntfy app).
Treat the URL as a secret: anyone who has it can post to your channel.

## Install

The public node gets it from `deploy/public-node/setup.sh` (set `ALERT_URL` when running it).
On a validator:

```bash
sudo mkdir -p /opt/luxechain && sudo cp -R monitor /opt/luxechain/
sudo install -m 0644 deploy/monitoring/luxe-watch.service deploy/monitoring/luxe-watch.timer /etc/systemd/system/
sudo install -m 0600 /dev/null /etc/luxe-watch.env
sudo tee /etc/luxe-watch.env >/dev/null <<'ENV'
ALERT_URL=https://discord.com/api/webhooks/...
VALIDATOR_ADDR=<hex address from: curl -s localhost:26657/status | jq -r .result.validator_info.address>
MIN_PEERS=3
ENV
sudo systemctl daemon-reload && sudo systemctl enable --now luxe-watch.timer
journalctl -u luxe-watch -n 5          # one status line per minute
```

Run it by hand any time: `node monitor/node-watch.js` (prints a status line; exit code 1 if
anything is wrong). Tested by `monitor/test-node-watch.js` against a local network.

For graphs and long-term history, also set `prometheus = true` in `config.toml` and scrape
port 26660 with Prometheus/Grafana; this watcher is the part that wakes someone up.
