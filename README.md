# LuxeChain

An independent proof-of-stake blockchain for LuxeCoin (LUXE), with full Ethereum compatibility
and IBC. Built on [Cosmos EVM](https://github.com/cosmos/evm) v0.7.5, the
[Cosmos SDK](https://github.com/cosmos/cosmos-sdk) v0.54 and CometBFT v0.39.

- **Ethereum:** MetaMask, Solidity contracts, ethers.js, Hardhat and Foundry work unchanged.
- **Cosmos:** staking, governance, and Keplr/Leap wallets.
- **IBC:** token transfers with 100+ other chains.

| Property | Value |
|---|---|
| Consensus | CometBFT proof of stake, instant finality (blocks are final once committed) |
| Native token | LUXE (base unit `aluxe`, 1 LUXE = 10^18 aluxe, the same 18 decimals as ETH) |
| Ethereum | EVM with JSON-RPC (`http://127.0.0.1:8545`), **EVM chain ID 5893**, EIP-1559 fees in LUXE |
| Native LUXE as ERC-20 | `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` (no wrapping needed) |
| Genesis supply | 1,000,000,000 LUXE |
| Inflation | 0%. Validators earn transaction fees |
| Addresses | Every account has both forms: `luxe1...` and `0x...` (same key, same balance) |
| Keys | `eth_secp256k1`, coin type 60: the same private key works in MetaMask |
| Binary | `luxechaind` |
| Interoperability | IBC (ibc-go v11): ICS-20 token transfers with any IBC chain, Tendermint light client |
| Execution | Sequential (BlockSTM parallel execution, virtual fees and optimistic execution are off) |
| Mempool | Cosmos EVM's Krakatoa app-side mempool: Ethereum transactions sent out of order wait for the missing nonce instead of being rejected |
| Modules | evm, erc20, feemarket, IBC transfer, bank, staking, distribution, slashing, governance, upgrades, authz, feegrant, evidence, mint (inflation off), consensus params |

## Build and develop

Requires Go 1.26+ and Node.js 20+ (for the explorer and Ethereum tests). Run `make help` for
every target.

```bash
make build            # builds build/luxechaind
make test             # Go unit tests
make lint             # gofmt, go vet, staticcheck, ShellCheck, ESLint
make security         # tests + known-vulnerability scan + explorer security tests
make evm-test         # Ethereum JSON-RPC + mempool tests (needs a running local network)
make invariant-test   # revert atomicity + randomized supply/balance fuzz (needs a running local network)
```

**Quality bar:** every change keeps the following green.
- `make lint`: no gofmt, vet, staticcheck, ShellCheck (any severity) or ESLint findings
- `make test`: unit tests, including LuxeChain's genesis defaults, `luxechaind init`
  output and chain-ID resolution
- the end-to-end suites: smoke, Ethereum, invariants (atomicity + fuzz), 4-validator fault tolerance,
  IBC, explorer security

GitHub Actions runs `.github/workflows/ci.yml` on every push: lint, unit tests, explorer security
and the local-network end-to-end tests, plus the testnet and IBC suites weekly or on demand.
Scripts work on macOS and Linux, including from paths that contain spaces.

## Run a local network

```bash
make localnet         # creates a fresh single-validator network in .localnet/
make start            # starts producing blocks (Ctrl+C to stop)
```

The local network has three test accounts (`validator`, `treasury`, `alice`) using an insecure
test keyring. **Never use these keys for anything real.** `make localnet` prints each account's
`luxe1...` and `0x...` address.

### Connect MetaMask

Add a network with RPC URL `http://127.0.0.1:8545`, chain ID `5893`, and currency symbol `LUXE`.
To use a test account, export its key with
`build/luxechaind keys unsafe-export-eth-key alice --home .localnet --keyring-backend test`
and import it into MetaMask. Local testing only.

### Try it

With the network running, in a second terminal:

```bash
scripts/smoke-test.sh     # Cosmos side: send, stake, overspend rejected, fixed supply
make evm-test             # Ethereum side (below)
```

The Ethereum test uses ethers.js the way a dApp or MetaMask would, and cross-checks every result
against the Cosmos side:

1. `eth_chainId` is 5893, blocks advance, and EIP-1559 fees work
2. One account has the same balance under its `0x...` and `luxe1...` addresses
3. An Ethereum transaction moves native LUXE, visible to both the EVM and the bank module
4. The **LuxeCoin ERC-20 contract** deploys, transfers and burns on LuxeChain
5. Native LUXE works as an ERC-20 at `0xEeee...EEeE`, and `transfer()` moves real LUXE
6. Gas is paid in LUXE

Or by hand:

```bash
build/luxechaind keys list --home .localnet --keyring-backend test
build/luxechaind query bank total-supply --home .localnet
build/luxechaind tx bank send treasury <luxe1-or-0x-address> 1000000000000000000000aluxe \
  --home .localnet --keyring-backend test --gas-prices 10000000000aluxe -y      # 1,000 LUXE
```

Ethereum JSON-RPC: http://localhost:8545 &nbsp;·&nbsp; REST API: http://localhost:1317 &nbsp;·&nbsp; CometBFT RPC: http://localhost:26657

**For dApp developers: add a gas margin to precompile calls.** Calls to the staking,
distribution and governance precompiles cost more or less gas depending on chain state that can
change between `eth_estimateGas` and the block that runs the transaction (for example, rewards
that reached the validator in between). Sending the bare estimate can occasionally run out of gas.
Use the estimate plus about 30% (`gasLimit: est * 13n / 10n` in ethers); unused gas is refunded
under the usual Ethereum rules. Plain transfers and ordinary contracts don't need this.

## Block explorer

```bash
make explorer         # http://127.0.0.1:3001, for a running node
```

The LuxeChain Explorer shows Ethereum and Cosmos activity side by side. It covers blocks,
transactions (with decoded ERC-20 transfers), accounts in both address formats, contracts,
validators and IBC channels, and it reads straight from the node. See
[explorer/README.md](explorer/README.md).

## Testnet faucet

```bash
FAUCET_KEY_FILE=/path/to/key make faucet   # http://127.0.0.1:3002
```

Hands out test LUXE with per-address and per-IP limits and an optional Cloudflare Turnstile bot
check, and refuses to run on a chain that isn't a test network. See [faucet/README.md](faucet/README.md).

## Run a 4-validator testnet

Four independent validator nodes on this machine, each with its own keys, data and ports,
connected over real P2P networking:

```bash
make testnet          # create .testnet/ with 4 validators (fresh genesis ceremony)
make testnet-start    # start all 4 in the background
make testnet-status   # heights, peers, and the validator set
make testnet-test     # fault-tolerance test (about 3 minutes)
make testnet-stop
```

Stop or start individual validators with `scripts/testnet-stop.sh 2` / `scripts/testnet-start.sh 2`.

The fault-tolerance test checks that:

1. All 4 nodes connect, bond, agree on the chain, and serve Ethereum JSON-RPC
2. A transaction sent through one node is confirmed on the others
3. With 1 of 4 validators offline, blocks keep coming (75% > 2/3)
4. The offline validator is automatically **jailed and slashed**
5. With too little stake online, the chain **halts instead of forking**
6. Stopped validators restart, catch up, unjail, and rejoin

Running validators on real servers: see [docs/VALIDATORS.md](docs/VALIDATORS.md). Recruiting operators and running the genesis ceremony: [docs/VALIDATOR_ONBOARDING.md](docs/VALIDATOR_ONBOARDING.md).

Running 4 nodes uses about 700 MB of RAM. Stop the testnet when you're not using it.

## IBC: connecting to other chains

LuxeChain speaks IBC, the protocol 100+ chains use to move tokens between each other with no
middleman holding funds. Each chain runs a light client of the other and verifies every
transfer cryptographically. A relayer only carries messages and can't steal or forge anything.

```bash
make relayer          # build the Go relayer into build/rly (one time)
make ibc-test         # two LuxeChain networks + relayer, end-to-end (about 3 minutes)
```

The test starts `luxechain-a` and `luxechain-b`, opens a transfer channel between them, and checks:

1. The light clients, connection and channel handshake complete
2. 100 LUXE sent A to B arrives as an IBC voucher (`ibc/...`) traced back to `aluxe`
3. The original 100 LUXE is **locked in escrow** on A: not destroyed, not duplicated
4. Sending it back burns the voucher on B and releases the escrow on A
5. A transfer that **times out** before delivery is **refunded** to the sender
6. Native LUXE supply never changes

Sending LUXE to another chain by hand:

```bash
build/luxechaind tx ibc-transfer transfer transfer channel-0 <address-on-other-chain> 1000000000000000000aluxe --from <key> ...
```

To connect to real IBC chains (Osmosis, Cosmos Hub, Noble for USDC), LuxeChain needs to be
publicly reachable. Then a relayer opens a channel to each, and LuxeChain is registered in the
[Cosmos chain registry](https://github.com/cosmos/chain-registry) so wallets and relayers find it.

## Design choices

- **Fixed supply, matching the LUXE token.** The mint module runs with inflation set to zero.
  Note that on any proof-of-stake chain, governance could vote to change parameters later.
- **Fees reward validators.** With no inflation, validator income is transaction fees. This is
  strong for holders but means validators need real usage to stay motivated, which matters most
  in the early days.
- **18 decimals.** LUXE uses the same precision as ETH and as the LUXE ERC-20 on Base, so EVM
  tools need no special handling and the bridge maps 1:1.
- **EIP-1559 fee market.** Gas prices adjust with demand, like Ethereum. Fees are paid in LUXE.
- **Upgradeable through governance.** The `upgrade` module lets the network coordinate software
  upgrades by on-chain vote, without hard forks.

## Security

Please report vulnerabilities privately: see [SECURITY.md](SECURITY.md). Run the automated checks
yourself with `make security`.

LuxeChain has been reviewed internally and is covered by the tests above. It has not had an independent
security audit, so please weigh that before relying on it.

## Networks

| | Mainnet | Testnet |
|---|---|---|
| Chain ID | `luxechain-1` | `luxechain-testnet-1` |
| EVM chain ID | 5893 | 58930 |
| Ethereum JSON-RPC | https://rpc.luxecoin.co | https://testnet-rpc.luxecoin.co |
| Explorer | https://explorer.luxecoin.co | https://testnet-explorer.luxecoin.co |
| Faucet | | https://testnet-faucet.luxecoin.co |

LuxeChain is young. Mainnet runs with one validator, operated by the LuxeCoin team, so today it
depends on that team to stay online and to behave. We're looking for independent operators to change
that, starting on the testnet: see [docs/JOIN_TESTNET.md](docs/JOIN_TESTNET.md).

## Relationship to the LUXE ERC-20

LUXE on Base is an ERC-20 with a fixed supply of one billion. A lock-and-release bridge connects it
to native LUXE here: LUXE is locked on one side before the same amount is released on the other. The
LUXE locked on Base plus the LUXE held by the bridge reserve on LuxeChain always adds up to
1,000,000,000. The bridge's operational code isn't part of this repository.

## Origin

Based on `evmd`, the reference chain of [Cosmos EVM](https://github.com/cosmos/evm) v0.7.5
(Apache 2.0), adapted for LuxeChain:
- `luxe` address prefixes and the `aluxe` denomination with LUXE metadata
- EVM chain ID 5893 and zero inflation
- native LUXE as an ERC-20, with the template's example tokens removed
- LuxeChain defaults built into `luxechaind init`
- tests, plus local, testnet and IBC tooling

## License

Apache License 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). `tests/evm/contracts` and
`dex/contracts` carry their own licence headers. The exchange scripts in `dex/` deploy Uniswap v2
from its official npm packages (GPL-3.0), which are downloaded, not included here.
