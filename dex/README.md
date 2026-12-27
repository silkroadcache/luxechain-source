# Exchange on LuxeChain (Uniswap v2)

Gives native LUXE a market on LuxeChain itself, so traders can keep its price in line with LUXE on
Base and BNB Chain (bridged 1:1). It is Uniswap v2 from the official npm builds, unchanged
(GPL-3.0), checked against the official pair code hash `0x96e8ac42…845f` before deploying.

- **Native LUXE, no wrapper token.** LuxeChain already exposes native LUXE as an ERC-20 at
  `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`, with the `deposit`/`withdraw` a WETH has. The
  router uses it as its WETH, so pools hold real native LUXE.
- **No protocol fee, ever.** The factory's `feeToSetter` is a burn address (`0x…dEaD`), so
  nobody can switch Uniswap's optional protocol fee on. Liquidity providers earn the usual 0.3%
  per swap; nobody else takes anything.

## Public testnet (luxechain-testnet-1, chain ID 58930)

| | Address |
|---|---|
| UniswapV2Factory | `0x355ED10d8DACa7e5D4D332DEF797d6961a9065b3` |
| UniswapV2Router02 | `0x6BB3f4142E14c3AE1b468280758989ff6D18fa93` |
| WLUXE (native LUXE as ERC-20) | `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` |
| Test USD (tUSD, 6 decimals; a test token with no value) | `0x1c9B9C2f00F1c6de590B093259581C032a3A9884` |
| LUXE/tUSD test pool | `0xB730626A0Dcc71F9841245C96b92453C222e7ef1` |

The test pool started with 1,000,000 test LUXE and 1,000,000 tUSD. The ratio is arbitrary: test
tokens have no value. Any Uniswap v2 tool works with the router above (also `testnet.json`).

## Run and deploy

```bash
npm ci && forge build      # forge builds the test token (contracts/TestToken.sol)
./test.sh                  # 13 checks on a throwaway chain: native LUXE pool, swaps both ways,
                           # liquidity in and out, nothing stuck in the router, supply still 1B
RPC=... KEY_FILE=... node deploy.js                                     # factory + router
RPC=... KEY_FILE=... TEST_POOL=1 POOL_LUXE=... POOL_TOKEN=... node deploy.js   # testnet only
```

`TEST_POOL` refuses any chain but the testnet. On mainnet LUXE's pools need real assets on
LuxeChain (for example USDC or ETH bridged from Base through their own Hyperlane routes); which
pools to open and how to fund them are decisions for the LuxeCoin team.
