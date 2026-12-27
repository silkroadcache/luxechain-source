// Deploys Uniswap v2 on LuxeChain from the official npm builds, unchanged:
//   UniswapV2Factory   feeToSetter = a burn address, so the protocol fee can never be switched on
//   UniswapV2Router02  with native LUXE's ERC-20 (0xEeee…EeE) as its "WETH": LuxeChain exposes native
//                      LUXE as an ERC-20 with deposit/withdraw, so pools hold native LUXE directly
// Liquidity providers earn Uniswap v2's usual 0.3% per swap; nobody else takes a fee.
//
// With TEST_POOL=1 (testnets only) it also deploys a test token (default "Test USD", tUSD) and
// opens a LUXE/tUSD pool with POOL_LUXE and POOL_TOKEN from the deployer. The ratio is arbitrary:
// test tokens have no value.
//
//   RPC=http://127.0.0.1:8545 KEY_FILE=faucet.key [TEST_POOL=1 POOL_LUXE=1000000 POOL_TOKEN=1000000] node deploy.js
// Writes the addresses to OUT (default deployment.json). Needs forge build for TEST_POOL.
"use strict";
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const NATIVE_ERC20 = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const BURN = "0x000000000000000000000000000000000000dEaD";
const FACTORY = require("@uniswap/v2-core/build/UniswapV2Factory.json");
const PAIR = require("@uniswap/v2-core/build/UniswapV2Pair.json");
const ROUTER = require("@uniswap/v2-periphery/build/UniswapV2Router02.json");
const PAIR_INIT_HASH = "0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f"; // official

const bytecode = (art) => (art.bytecode.startsWith("0x") ? art.bytecode : "0x" + art.bytecode);

async function deploy(wallet, opts = {}) {
  if (ethers.keccak256(bytecode(PAIR)) !== PAIR_INIT_HASH) throw new Error("UniswapV2Pair build is not the official one");
  if (!ROUTER.bytecode.includes(PAIR_INIT_HASH.slice(2))) throw new Error("router build does not expect the official pair");
  const provider = wallet.provider;
  const { chainId } = await provider.getNetwork();
  const n = new ethers.Contract(NATIVE_ERC20, ["function symbol() view returns (string)"], provider);
  if ((await n.symbol()) !== "LUXE") throw new Error(`no native LUXE ERC-20 at ${NATIVE_ERC20} on chain ${chainId}`);

  const factory = await new ethers.ContractFactory(FACTORY.abi, bytecode(FACTORY), wallet).deploy(BURN);
  await factory.waitForDeployment();
  const router = await new ethers.ContractFactory(ROUTER.abi, bytecode(ROUTER), wallet).deploy(await factory.getAddress(), NATIVE_ERC20);
  await router.waitForDeployment();
  const out = {
    chainId: Number(chainId), factory: await factory.getAddress(), router: await router.getAddress(),
    wluxe: NATIVE_ERC20, feeToSetter: BURN, pairInitCodeHash: PAIR_INIT_HASH,
  };

  if (opts.testPool) {
    // Test tokens only on the testnet (58930), or on a throwaway local chain when the caller says so.
    if (chainId !== 58930n && !opts.local) throw new Error(`TEST_POOL is for the testnet only, not chain ${chainId}`);
    const T = JSON.parse(fs.readFileSync(path.join(__dirname, "out/TestToken.sol/TestToken.json"), "utf8"));
    const me = await wallet.getAddress();
    const supply = ethers.parseUnits(String(opts.tokenSupply || 1_000_000_000), opts.decimals ?? 6);
    const token = await new ethers.ContractFactory(T.abi, T.bytecode.object, wallet)
      .deploy(opts.tokenName || "Test USD", opts.tokenSymbol || "tUSD", opts.decimals ?? 6, supply, me);
    await token.waitForDeployment();
    const tokenAmt = ethers.parseUnits(String(opts.poolToken), opts.decimals ?? 6);
    await (await token.approve(out.router, tokenAmt)).wait();
    const deadline = Math.floor(Date.now() / 1000) + 600;
    await (await router.addLiquidityETH(await token.getAddress(), tokenAmt, 0, 0, me, deadline, { value: ethers.parseEther(String(opts.poolLuxe)) })).wait();
    out.testToken = { address: await token.getAddress(), name: opts.tokenName || "Test USD", symbol: opts.tokenSymbol || "tUSD", decimals: opts.decimals ?? 6 };
    out.testPool = await factory.getPair(NATIVE_ERC20, out.testToken.address);
  }
  return out;
}

module.exports = { deploy, NATIVE_ERC20, BURN, FACTORY, PAIR, ROUTER };

if (require.main === module) {
  (async () => {
    const provider = new ethers.JsonRpcProvider(process.env.RPC || "http://127.0.0.1:8545");
    let key = process.env.KEY || fs.readFileSync(process.env.KEY_FILE, "utf8").trim();
    if (!key.startsWith("0x")) key = "0x" + key;
    const wallet = new ethers.NonceManager(new ethers.Wallet(key, provider));
    const out = await deploy(wallet, {
      testPool: process.env.TEST_POOL === "1", poolLuxe: process.env.POOL_LUXE || "1000000", poolToken: process.env.POOL_TOKEN || "1000000",
    });
    fs.writeFileSync(process.env.OUT || path.join(__dirname, "deployment.json"), JSON.stringify(out, null, 2) + "\n");
    console.log(JSON.stringify(out, null, 2));
  })().catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
}
