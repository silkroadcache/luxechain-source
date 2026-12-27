# LuxeChain testnet faucet

A small web page and server that sends a fixed amount of **test** LUXE to anyone who asks, so
validator candidates and developers can try the testnet. One dependency (`ethers`).

```bash
make localnet && make start                 # a running node
# Put a funded test key in a file only you can read:
build/luxechaind keys unsafe-export-eth-key treasury --keyring-backend test --home .localnet > /tmp/faucet.key
chmod 600 /tmp/faucet.key
FAUCET_KEY_FILE=/tmp/faucet.key make faucet  # open http://127.0.0.1:3002
make faucet-test                            # 27 checks against the running node
```

## Safety built in

- **Test networks only.** At start-up it reads the chain ID from the node and refuses to run unless
  it contains `testnet`, `devnet`, `local` or `ceremony`.
- **The key file must be private** (`chmod 600`), or the faucet refuses to start. Give the faucet its
  own key holding only what it should hand out; top it up from the treasury now and then.
- **Limits:** one claim per address per window (default 24 h), and `PER_IP` claims per IP per window.
  Addresses that already hold `MAX_BALANCE` are refused. Checks are reserved before sending, so
  parallel requests for one address pay once. With `STATE_FILE` the limits survive restarts.
- **Bot check:** optional Cloudflare Turnstile. Use it on any public faucet; without it, scripts can
  drain the faucet from many IPs.
- **Strict page:** CSP allows only the faucet's own files (plus Turnstile when enabled), no framing.
  Only `index.html`, `app.js`, `style.css` and `logo.svg` are served. Request bodies are capped at 4 KB.
- Transactions are sent one at a time, so nonces never collide.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `FAUCET_KEY_FILE` | (required) | File holding the faucet's private key (hex), mode 600 |
| `ETH_URL` | `http://127.0.0.1:8545` | Node's Ethereum JSON-RPC |
| `RPC_URL` | `http://127.0.0.1:26657` | Node's CometBFT RPC (used for the chain-ID check) |
| `AMOUNT` | `10` | LUXE per claim |
| `MAX_BALANCE` | `100` | Refuse addresses already holding this much |
| `WINDOW_HOURS` | `24` | Limit window |
| `PER_IP` | `3` | Claims per IP per window |
| `STATE_FILE` | (none) | JSON file to keep limits across restarts |
| `TURNSTILE_SITEKEY`, `TURNSTILE_SECRET` | (none) | Cloudflare Turnstile; set both or neither |
| `TRUST_PROXY` | `0` | `1` = take the client IP from `CF-Connecting-IP` / `X-Forwarded-For`. Only behind a proxy you control, or clients can fake their IP |
| `HOST`, `PORT` | `127.0.0.1`, `3002` | Listen address |

## Running it publicly

Run it on the same server as a non-validator RPC node (never on a validator), bound to
`127.0.0.1`, behind a reverse proxy with TLS (or a Cloudflare Tunnel) and `TRUST_PROXY=1`.
Create a Turnstile widget for the faucet's hostname in the Cloudflare dashboard and set both keys.
Watch `/health`: it returns 503 when fewer than two claims are left.
