// Uniswap v2 on LuxeChain, end to end, against a running chain (test.sh starts a throwaway one):
// deploy, a LUXE/tUSD pool holding native LUXE, swaps both ways, liquidity in and out, nothing
// left stuck in the router, and the native supply still exactly 1B.
//   RPC=... KEY=0x... node test.js
"use strict";
const { ethers } = require("ethers");
const { deploy, NATIVE_ERC20, BURN, PAIR, ROUTER, FACTORY } = require("./deploy");

const provider = new ethers.JsonRpcProvider(process.env.RPC, undefined, { pollingInterval: 300 });
const lp = new ethers.NonceManager(new ethers.Wallet(process.env.KEY, provider));
const E = ethers.parseEther;
const ERC20 = ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"];
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) pass++; else fail++; console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : `  (${detail})`}`); };
const deadline = () => Math.floor(Date.now() / 1000) + 600;

async function main() {
  const d = await deploy(lp, { testPool: true, local: true, poolLuxe: "1000", poolToken: "1000" });
  const router = new ethers.Contract(d.router, ROUTER.abi, lp);
  const factory = new ethers.Contract(d.factory, FACTORY.abi, provider);
  const pair = new ethers.Contract(d.testPool, PAIR.abi, provider);
  const token = new ethers.Contract(d.testToken.address, ERC20, lp);
  const native = new ethers.Contract(NATIVE_ERC20, ERC20, provider);

  ok("factory's protocol fee can never be switched on (feeToSetter is a burn address)", (await factory.feeToSetter()) === BURN && (await factory.feeTo()) === ethers.ZeroAddress);
  ok("router uses native LUXE's ERC-20 as its WETH", (await router.WETH()) === NATIVE_ERC20);
  const [r0, r1] = await pair.getReserves();
  const luxeIs0 = (await pair.token0()) === NATIVE_ERC20;
  const [rl, rt] = luxeIs0 ? [r0, r1] : [r1, r0];
  ok("the pool holds 1,000 native LUXE and 1,000 tUSD", rl === E("1000") && rt === ethers.parseUnits("1000", 6));
  ok("its LUXE is real native LUXE (the pair's native balance)", (await provider.getBalance(d.testPool)) === E("1000"));

  // A fresh trader, funded with native LUXE only.
  const trader = ethers.Wallet.createRandom().connect(provider);
  await (await lp.sendTransaction({ to: trader.address, value: E("100") })).wait();
  const tr = new ethers.Contract(d.router, ROUTER.abi, trader);

  // Buy tUSD with 10 LUXE.
  let before = await provider.getBalance(trader.address);
  let rc = await (await tr.swapExactETHForTokens(0, [NATIVE_ERC20, d.testToken.address], trader.address, deadline(), { value: E("10") })).wait();
  const gotT = await token.balanceOf(trader.address);
  const spent = before - (await provider.getBalance(trader.address)) - rc.gasUsed * rc.gasPrice;
  ok("LUXE -> tUSD: the trader paid exactly 10 native LUXE", spent === E("10"), ethers.formatEther(spent));
  const expect = (E("10") * 997n * ethers.parseUnits("1000", 6)) / (E("1000") * 1000n + E("10") * 997n);
  ok("LUXE -> tUSD: received exactly Uniswap v2's amount after the 0.3% fee", gotT === expect, `${gotT} vs ${expect}`);

  // Sell it all back.
  await (await new ethers.Contract(d.testToken.address, ERC20, trader).approve(d.router, gotT)).wait();
  before = await provider.getBalance(trader.address);
  rc = await (await tr.swapExactTokensForETH(gotT, 0, [d.testToken.address, NATIVE_ERC20], trader.address, deadline())).wait();
  const gotL = (await provider.getBalance(trader.address)) - before + rc.gasUsed * rc.gasPrice;
  ok("tUSD -> LUXE: the trader received native LUXE", gotL > E("9.9") && gotL < E("10"), ethers.formatEther(gotL));
  ok("tUSD -> LUXE: their tUSD went to the pool", (await token.balanceOf(trader.address)) === 0n);

  // Nothing stuck in the router, and the pool's native balance matches its reserve.
  ok("the router holds no LUXE and no tUSD", (await provider.getBalance(d.router)) === 0n && (await token.balanceOf(d.router)) === 0n);
  const [a0, a1] = await pair.getReserves();
  ok("the pool's native LUXE balance equals its LUXE reserve", (await provider.getBalance(d.testPool)) === (luxeIs0 ? a0 : a1));
  ok("the pool's constant product only grew (fees stay in the pool)", a0 * a1 >= r0 * r1);

  // Liquidity out: the provider gets native LUXE and tUSD back.
  const lpTokens = await pair.balanceOf(await lp.getAddress());
  await (await new ethers.Contract(d.testPool, ERC20, lp).approve(d.router, lpTokens)).wait();
  before = await provider.getBalance(await lp.getAddress());
  rc = await (await router.removeLiquidityETH(d.testToken.address, lpTokens, 0, 0, await lp.getAddress(), deadline())).wait();
  const back = (await provider.getBalance(await lp.getAddress())) - before + rc.gasUsed * rc.gasPrice;
  ok("removing liquidity returns native LUXE to the provider", back > E("999"), ethers.formatEther(back));

  // The supply cap: the native ERC-20 and the chain both still say exactly 1B.
  const supply = await new ethers.Contract(NATIVE_ERC20, ["function totalSupply() view returns (uint256)"], provider).totalSupply();
  ok("native LUXE supply is still exactly 1,000,000,000", supply === E("1000000000"));
  void native;

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
