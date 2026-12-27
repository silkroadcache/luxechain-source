# Running a LuxeChain testnet across real servers

`scripts/testnet.sh` does every step below on one machine. On real servers the same steps
are split between a **coordinator** (assembles genesis) and each **validator operator**.

## Server requirements (per validator)

- 4+ CPU cores, 16 GB RAM, 500 GB SSD/NVMe, Linux (Ubuntu 22.04/24.04)
- Static public IP. Firewall: **open 26656/tcp** (P2P). Keep 26657 (RPC), 8545/8546 (Ethereum JSON-RPC/WebSocket), 1317 (REST)
  and 9090 (gRPC) private, or behind a reverse proxy on a separate RPC node.
- Build: `make build`, then copy `build/luxechaind` to `/usr/local/bin/`.
- Block execution: a full 30M-gas block takes about 1 s in the worst case on a 2019 4-core laptop. Run `scripts/bench.sh` on your own hardware to check it.

## Genesis ceremony

`scripts/validator-join.sh` and `scripts/genesis-coordinator.sh` run these steps, with hash checks;
see [VALIDATOR_ONBOARDING.md](VALIDATOR_ONBOARDING.md). The table shows what they do underneath.

| Step | Who | Command |
|---|---|---|
| 1 | Each validator | `luxechaind init <moniker> --chain-id luxechain-testnet-1` and `luxechaind config set client chain-id luxechain-testnet-1` |
| 2 | Each validator | `luxechaind keys add <name>`, then send the `luxe1...` address to the coordinator |
| 3 | Coordinator | `luxechaind genesis add-genesis-account <addr> <amount>aluxe` for every account, apply chain parameters (see the Python block in `scripts/testnet.sh`), and share the pre-genesis file |
| 4 | Each validator | Copy pre-genesis to `~/.luxechain/config/genesis.json`, then `luxechaind genesis gentx <name> <stake>aluxe --chain-id luxechain-testnet-1 --moniker <moniker>` and send the gentx JSON to the coordinator |
| 5 | Coordinator | Put all gentx files in `config/gentx/`, run `luxechaind genesis collect-gentxs` and `luxechaind genesis validate-genesis`, and publish the final `genesis.json` with its SHA-256 |
| 6 | Each validator | Install the final genesis and check the hash. Set `persistent_peers` in `config.toml` to the others' `<node-id>@<ip>:26656` (`luxechaind comet show-node-id`). Enable `[json-rpc]` in `app.toml` on nodes that serve Ethereum RPC |
| 6b | Each validator | Run `luxechaind doctor` and fix every FAIL before starting (it reads the config and changes nothing) |
| 7 | Everyone | Start at an agreed time with `deploy/luxechaind.service`. Blocks begin once validators holding more than 2/3 of stake are online |

## Check your node: `luxechaind doctor`

Run it after any config change. It reads `app.toml`, `config.toml`, `client.toml`, `genesis.json`
and the key files, prints PASS / WARN / FAIL for each check, and exits non-zero on any FAIL, so it
can gate a deploy script. It flags:

- JSON-RPC with `allow-insecure-unlock`, or the `personal`/`debug`/`admin`/`miner` namespaces on a
  public address (FAIL); JSON-RPC, REST, gRPC or CometBFT RPC reachable from outside (WARN)
- an empty `minimum-gas-prices`, the wrong EVM chain ID (5893 on mainnet, 58930 on testnets), a `client.toml` chain ID
  that doesn't match genesis, or a genesis that allows inflation (FAIL)
- key files readable by other users (FAIL) and the `test` keyring (WARN)
- `double_sign_check_height = 0` (WARN). Setting it to about 10 makes a second copy of your node
  refuse to start instead of double-signing; the cost is a restart waits about 10 blocks.

## Rules the chain enforces

These are checked by every node, so transactions that break them are refused:

- **At most 32 messages per transaction**, counting messages nested in `authz exec` and
  governance proposals. **Relayers:** keep messages per transaction at 32 or less. Hermes
  (`max_msg_num`) and the Go relayer default to 30, which fits.
- **Fixed supply.** Proposals that would enable inflation are refused, and if total supply ever
  goes above 1,000,000,000 LUXE the chain halts at that block on every validator. If that
  happens, don't restart with changes on your own: wait for the coordinated upgrade.
- **The native LUXE ERC-20 address `0xEeee…EEeE`** can't receive Cosmos-side transfers (bank,
  IBC, vesting, rewards). Monitoring tip: alert on the `luxe_native_erc20_stranded` and
  `luxe_supply_cap_exceeded` block events; neither should ever appear.

## Key safety: the most important part

- `config/priv_validator_key.json` is the validator's signing key. **Back it up offline.**
- **Never run the same validator key on two machines at once.** Signing two different blocks
  at the same height is double-signing: the validator is slashed 5% and permanently banned
  ("tombstoned"). Most real-world slashing comes from failover setups that do this by accident.
- For mainnet, use a remote signer (TMKMS or Horcrux) and **sentry nodes**, so the validator's
  IP is never public.
- Use the `file` or `os` keyring backend on servers, never `test`.

## Before a public mainnet

- **Restore production slashing parameters.** The testnet jails after about 20 seconds offline.
  Use SDK defaults or similar: `signed_blocks_window` 10000+, `downtime_jail_duration` 600s,
  `slash_fraction_downtime` 0.01%, `slash_fraction_double_sign` 5%. These are now the built-in defaults; only the testnet script uses faster values.
- Restore real governance periods (e.g. 7 days voting) instead of 120s.
- Use **Cosmovisor** for automatic binary swaps at governance-approved upgrade heights
  ([UPGRADES.md](UPGRADES.md); `make cosmovisor`, unit `deploy/luxechaind-cosmovisor.service`).
- Alert on missed blocks, peer count, disk and supply: `monitor/node-watch.js`
  ([deploy/monitoring/README.md](../deploy/monitoring/README.md)). For graphs, also turn on `prometheus = true`.
- Aim for many independent validators (dozens) in different providers and countries, with
  no single one holding 1/3 of stake. Over 1/3 can halt the chain, and over 2/3 can control it.
