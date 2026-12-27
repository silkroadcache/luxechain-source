# LuxeChain Explorer

A block explorer for LuxeChain that shows the **Ethereum and Cosmos sides together**. It reads
straight from a node, with no database or indexer to run.

```bash
make localnet && make start      # a running node
make explorer                    # open http://127.0.0.1:3001
```

## What it shows

- **Home:** latest block, block time, validators, total supply, % staked, gas price; live-updating
  latest blocks and transactions (EVM and Cosmos, tagged)
- **Blocks:** hash, time, proposer (by validator name), signatures, every transaction with gas and status
- **Transactions:**
  - Ethereum txs: from/to, value, fee breakdown, EIP-1559 type, contract creation, decoded ERC-20 transfers
  - Cosmos txs: messages, fee, gas, memo, and the chain's exact error for failed txs
- **Addresses:** both `0x...` (EIP-55 checksummed) and `luxe1...` forms; LUXE and IBC balances;
  stakes; recent transactions. Contracts are detected, and ERC-20 name, symbol, decimals and live
  supply are read automatically.
- **Validators:** status, jailed flag, stake, voting power, commission
- **IBC:** channels, the chain on the other side, state, and LUXE held in escrow
- **Search:** block height, Ethereum or Cosmos tx hash, `0x...` / `luxe1...` / `luxevaloper1...` address

## How it works

`server.js` (no dependencies) serves the web app and proxies three node endpoints, so the node
needs no CORS changes:

| Path | Node endpoint | Default |
|---|---|---|
| `/rpc` | CometBFT RPC | `RPC_URL=http://127.0.0.1:26657` |
| `/api` | Cosmos REST (`[api] enable = true`) | `API_URL=http://127.0.0.1:1317` |
| `/eth` | Ethereum JSON-RPC (`[json-rpc] enable = true`) | `ETH_URL=http://127.0.0.1:8545` |

The proxy is **read-only**:
- Cosmos endpoints accept only GET requests.
- Ethereum JSON-RPC accepts only read methods; `eth_sendRawTransaction` and similar are refused.
- Static files can't be read outside `public/`.

Example: the 4-validator testnet's second node is
`RPC_URL=http://127.0.0.1:26757 API_URL=http://127.0.0.1:1417 ETH_URL=http://127.0.0.1:8645 make explorer`.

## For a public network

This explorer is a good fit for testnets and for running next to your own node. Because it has
no indexer, address history is limited to what the node's transaction index returns, and nothing
survives node pruning. For a public mainnet, also run the standard explorers:

- **[Blockscout](https://github.com/blockscout/blockscout):** full EVM explorer with contract
  verification, token pages and an API. Needs Postgres and Docker.
- **[Ping.pub](https://github.com/ping-pub/explorer):** a widely used Cosmos explorer
  (governance, staking, IBC). Configured with a JSON file.

Bind `HOST=0.0.0.0` only behind a reverse proxy with TLS and rate limits.
