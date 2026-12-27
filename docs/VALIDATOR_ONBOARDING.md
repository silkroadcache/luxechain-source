# Validator onboarding: public testnet `luxechain-testnet-1`

This is the playbook for getting independent operators from "interested" to "signing blocks".
Server requirements, key safety and the rules the chain enforces are in [VALIDATORS.md](VALIDATORS.md);
read that too.

Two scripts do the ceremony, so nobody types long `luxechaind genesis` commands by hand:

| Script | Who runs it |
|---|---|
| `scripts/validator-join.sh` | Each validator operator, on their own server |
| `scripts/genesis-coordinator.sh` | The coordinator (one person), on any machine |

`scripts/ceremony-test.sh` (also `make ceremony-test`, and in CI) runs the whole ceremony
with 3 validators on one machine, starts the chain and checks that all 3 sign blocks.

**Nobody ever sends a mnemonic, a `priv_validator_key.json` or a keyring file to anyone.**
The only things that travel are: an address, a signed gentx file, and the published genesis.

## 1. Recruiting

Aim for at least 4 validators at launch (the chain keeps running with one down), run by
different people, on different hosting providers and, ideally, in different countries.
No single operator should hold a third of the stake.

Message to send prospective operators (edit freely):

> LuxeChain is a new Cosmos SDK + EVM chain for LuxeCoin (LUXE). We're forming the validator
> set for its public testnet, `luxechain-testnet-1`, and would like you to run one.
>
> - Testnet LUXE has no value and is unrelated to the LUXE token on Base.
> - Server: 4+ cores, 16 GB RAM, 500 GB SSD, Ubuntu 22.04/24.04, a static public IP,
>   port 26656/tcp open.
> - Time: about 1 hour to set up, plus being reachable on launch day and for upgrades.
> - You keep all of your own keys. We never ask for them.
>
> Interested? Reply with the answers to the questions below.

## 2. Application questions

1. Name or organisation, and a contact for urgent issues (chat handle + email).
2. Security contact email (published on-chain in your validator description).
3. Hosting provider and country of the server.
4. Previous Cosmos validator experience (chain names), if any.
5. How you will protect the validator key (e.g. TMKMS/Horcrux planned for mainnet, offline backup).
6. Can you be online for a coordinated start, and within 24 h for an upgrade?

Prefer operators who answer 5 well over operators with big numbers.

## 3. Timeline

| Day | Coordinator | Validators |
|---|---|---|
| 0 | Confirm the list of operators; agree the self-stake (testnet default 5,000,000 LUXE) | Build or install `luxechaind` (same commit as the coordinator), open 26656/tcp |
| 1 | `genesis-coordinator.sh init` | `validator-join.sh init <moniker>`; send the **operator address** to the coordinator |
| 2 | `add-account` for each address; `pregenesis <treasury>`; send `pre-genesis.json` + its SHA-256 to everyone | |
| 3 | | `validator-join.sh gentx …`; send the **gentx file** to the coordinator |
| 4 | `collect <gentx dir>`; publish `genesis.json`, its SHA-256 and `peers.txt`; announce the start time (UTC) | `validator-join.sh finalize …`; fix any doctor FAIL |
| 5 | Start | Start at the agreed time |

Publish the genesis SHA-256 in more than one place (e.g. the repo and the announcement), so a
tampered download is noticed.

## 4. Validator steps

```bash
# On your server, after building or installing luxechaind:
git clone <LuxeChain repo> && cd LuxeChain
scripts/validator-join.sh init my-moniker
```

This creates the node in `~/.luxechain`, an **encrypted** operator key (the `file` keyring asks
for a passphrase), and turns on double-sign protection. It prints your node ID and operator
address. **Write the mnemonic down offline.** Back up `~/.luxechain/config/priv_validator_key.json`
offline as well. Send only the `luxe1…` address to the coordinator.

When you receive `pre-genesis.json` and its SHA-256:

```bash
WEBSITE=https://example.org SECURITY_CONTACT=security@example.org \
  scripts/validator-join.sh gentx pre-genesis.json <sha256> 5000000 <your public IPv4>
```

It refuses a file whose hash doesn't match. Send the printed `gentx-<node id>.json` file back.

When the final `genesis.json`, its SHA-256 and `peers.txt` are published:

```bash
scripts/validator-join.sh finalize genesis.json <sha256> peers.txt
```

It checks the hash, installs the genesis, sets your peers and runs `luxechaind doctor`, which
must show no FAIL. Then install `deploy/luxechaind.service` and start at the agreed time.

Settings: `LUXE_HOME`, `CHAIN_ID`, `KEY_NAME`, `KEYRING`, `P2P_PORT` and `COMMISSION`
(default 0.05, the chain minimum) can be set as environment variables.

## 5. Coordinator steps

```bash
scripts/genesis-coordinator.sh init
scripts/genesis-coordinator.sh add-account luxe1…operatorA 10000000   # repeat for each operator
scripts/genesis-coordinator.sh pregenesis luxe1…treasury
# … collect gentx files into ./gentxs/ …
scripts/genesis-coordinator.sh collect gentxs
```

- Amounts are whole LUXE. The treasury automatically receives the rest, so the supply is
  exactly 1,000,000,000 LUXE; `collect` refuses a genesis where it isn't.
- `PROFILE=testnet` (default) shortens governance to one day so upgrades can be practised.
  Slashing keeps the production defaults. `PROFILE=mainnet` changes nothing.
- `collect` always starts again from the published pre-genesis, and checks that every gentx
  carries a `node-id@ip:port` so `peers.txt` is complete.
- Work happens in `./ceremony/` (set `CEREMONY` to move it). Keep that folder: it is the
  record of the ceremony.

## 6. After launch

- Coordinator: run the faucet ([faucet/README.md](../faucet/README.md)) on a public RPC node, so
  operators and developers can get test LUXE.
- Each operator: Prometheus on, alerts on missed blocks, peers and disk (see VALIDATORS.md).
- Keep a shared contact list for incidents and upgrades. Never share keys in it.
- Practise one software upgrade through governance in the first weeks, while it's cheap.
