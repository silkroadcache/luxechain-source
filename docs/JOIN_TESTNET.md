# Run a LuxeChain testnet validator

This guide takes you from an empty server to a working validator on the running LuxeChain testnet.
Expect about an hour, most of it waiting for your node to sync.

| | |
|---|---|
| Network | `luxechain-testnet-1` (EVM chain ID 58930) |
| Test LUXE | Free, no value, and unrelated to LUXE on Base, BNB Chain or LuxeChain mainnet |
| Explorer | https://testnet-explorer.luxecoin.co |
| Contact | contact@luxecoin.co |

**We will never ask for your recovery words, a password, or any key file.** The only things you send
us are your answers to the application questions and your `luxe1…` address.

## What you need

- A Linux server (64-bit Intel or AMD) with 4+ cores, 16 GB RAM and 200 GB of SSD space. Ubuntu 22.04
  or 24.04, or Debian 12 or 13.
- A static public IPv4 address. Open port **26656/tcp**; keep every other LuxeChain port closed.
- `jq` and `curl`: `sudo apt install jq curl`

## 1. Download and check

Download the `luxechain-testnet` package and its SHA-256 from the address in your invitation, then:

```bash
sha256sum luxechain-testnet-linux-amd64.tar.gz     # must match the published SHA-256
tar xzf luxechain-testnet-linux-amd64.tar.gz
cd luxechain-testnet && sha256sum -c SHA256SUMS
sudo install -m 755 luxechaind /usr/local/bin/luxechaind
```

If a hash doesn't match, stop and tell us.

## 2. Create your node

Use a normal user account, not root. Your node gets its own new keys, on your server only.

```bash
./testnet-join.sh setup "Your validator name" <your public IPv4>
```

It checks the genesis file, connects you to the network's entry point, turns on double-sign
protection and runs `luxechaind doctor`, which must show no FAIL.

**Back up `~/.luxechain/config/priv_validator_key.json` offline now.** Never run it on two machines
at once: signing twice costs 5% of your stake and permanently removes your validator.

## 3. Start and sync

```bash
sed "s/YOUR_USER/$USER/g" luxechaind.service | sudo tee /etc/systemd/system/luxechaind.service
sudo systemctl daemon-reload && sudo systemctl enable --now luxechaind
./testnet-join.sh status
```

Wait until it says `Catching up:  false`. Your node checks every block since the first one.

## 4. Create your operator key and get test LUXE

```bash
./testnet-join.sh key
```

Choose a strong passphrase, and write the recovery words down offline. Send us **only** the
`luxe1…` address. We'll send 150,010 test LUXE: 150,000 to stake and 10 for fees.

## 5. Become a validator

Wait for the joining day in your invitation: the first group joins together (see "How stake works").

```bash
WEBSITE=https://example.org SECURITY_CONTACT=security@example.org \
  ./testnet-join.sh validate 150000
```

`./testnet-join.sh status` should then show your voting power and "active validator", and you'll
appear in the explorer.

## Running it well

- **Stay online.** A validator that misses more than half of the last 10,000 blocks (about 14 hours)
  loses 0.01% of its stake and is paused. To return, once your node is synced again:
  `luxechaind tx slashing unjail --from operator --chain-id luxechain-testnet-1 --gas-prices 10000000000aluxe`
- **Restarts:** wait about a minute between stopping and starting. Double-sign protection refuses to
  start a node that signed one of the last 10 blocks; the service keeps retrying until it can.
  If the whole network has stopped, it can't start at all: contact us, and don't turn the protection off.
- **Moving servers:** stop the old node for good first, then move the key *and*
  `data/priv_validator_state.json` together.
- **Upgrades** are announced by email and voted on-chain. Please be able to upgrade within 24 hours.
- **Leaving:** tell us first, then unbond with `luxechaind tx staking unbond`. Unbonding takes 21 days.

## How stake works

The team's validator has 1,000,000 test LUXE. Outside validators start with 150,000 each, and the first
four join on the same day. That matters: while one validator holds more than two thirds of the stake,
it can finish blocks before smaller validators' votes arrive, so they look absent when they aren't.
With four outside validators the team holds 62.5%, every block needs an outside vote, and any one
validator can go offline without stopping the network.

Once at least 4 outside validators have run steadily for two weeks, we even out the stake so that
nobody, including the LuxeCoin team, holds a third of it.
