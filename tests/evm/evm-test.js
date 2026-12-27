// End-to-end Ethereum compatibility test against a running local LuxeChain node
// (scripts/localnet.sh --reset && scripts/start.sh). Uses ethers.js exactly like a dApp
// or MetaMask would, then cross-checks every result against the Cosmos side.
//
// Usage: npm test   (env: RPC, LUXECHAIND, LUXE_HOME)

const { ethers } = require("ethers");
const { execFileSync } = require("child_process");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const RPC = process.env.RPC || "http://127.0.0.1:8545";
const BIN = process.env.LUXECHAIND || path.join(ROOT, "build/luxechaind");
const HOME = process.env.LUXE_HOME || path.join(ROOT, ".localnet");
const EXPECTED_CHAIN_ID = 5893n;
const NATIVE_ERC20 = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const LUXE = 10n ** 18n;

const cli = (...args) => execFileSync(BIN, [...args, "--home", HOME], { encoding: "utf8" }).trim();
const ethKey = (name) => "0x" + cli("keys", "unsafe-export-eth-key", name, "--keyring-backend", "test");
const bech32Of = (hex) => cli("debug", "addr", hex).match(/Bech32 Acc:? (\S+)/)[1];
const cosmosBalance = (hex) =>
  BigInt(JSON.parse(cli("q", "bank", "balance", bech32Of(hex), "aluxe", "-o", "json")).balance.amount);

let failures = 0;
function check(cond, msg) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failures++;
}
const fmt = (wei) => ethers.formatEther(wei) + " LUXE";

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, undefined, { polling: true, pollingInterval: 500 });
  // NonceManager counts alice's nonces locally. Asking the node for the next nonce right after a
  // block can briefly return a stale value under load (seen once in CI), so the test doesn't.
  const aliceWallet = new ethers.Wallet(ethKey("alice"), provider);
  const alice = new ethers.NonceManager(aliceWallet);
  alice.address = aliceWallet.address;
  const fresh = ethers.Wallet.createRandom().connect(provider);

  console.log("== Network");
  const net = await provider.getNetwork();
  check(net.chainId === EXPECTED_CHAIN_ID, `eth_chainId is ${net.chainId} (LuxeChain EVM chain ID)`);
  const b1 = await provider.getBlockNumber();
  await new Promise((r) => setTimeout(r, 4500));
  check((await provider.getBlockNumber()) > b1, "blocks advance over JSON-RPC");
  const fee = await provider.getFeeData();
  check(fee.maxFeePerGas !== null, `EIP-1559 fees supported (base fee ${ethers.formatUnits(fee.gasPrice, "gwei")} gwei)`);

  console.log("== One account, two address formats");
  const ethBal = await provider.getBalance(alice.address);
  check(ethBal === cosmosBalance(alice.address),
    `alice ${alice.address} = ${bech32Of(alice.address)}: ${fmt(ethBal)} on both sides`);

  console.log("== Native LUXE transfer via an Ethereum transaction");
  let tx = await alice.sendTransaction({ to: fresh.address, value: 5n * LUXE });
  let rc = await tx.wait();
  check(rc.status === 1, `tx ${tx.hash.slice(0, 18)}... mined in block ${rc.blockNumber}`);
  check((await provider.getBalance(fresh.address)) === 5n * LUXE, "recipient sees 5 LUXE via eth_getBalance");
  check(cosmosBalance(fresh.address) === 5n * LUXE, "and 5 LUXE via the Cosmos bank module");

  console.log("== Solidity: deploy the LuxeCoin ERC-20 on LuxeChain");
  const art = require("./fixtures/LuxeCoin.json");
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, alice);
  const token = await factory.deploy(alice.address);
  await token.waitForDeployment();
  const tokenAddr = await token.getAddress();
  check((await provider.getCode(tokenAddr)).length > 2, `contract deployed at ${tokenAddr}`);
  check((await token.symbol()) === "LUXE" && (await token.totalSupply()) === 1_000_000_000n * LUXE,
    "symbol() = LUXE, totalSupply() = 1,000,000,000");
  rc = await (await token.transfer(fresh.address, 250n * LUXE)).wait();
  check(rc.status === 1 && (await token.balanceOf(fresh.address)) === 250n * LUXE,
    "ERC-20 transfer of 250 tokens works, Transfer event emitted: " + (rc.logs.length > 0));
  rc = await (await token.connect(fresh).burn(50n * LUXE)).wait();
  check((await token.totalSupply()) === (1_000_000_000n - 50n) * LUXE, "burn() from a second account works");

  console.log("== Native LUXE as an ERC-20 (no wrapping)");
  const erc20Abi = [
    "function name() view returns (string)", "function symbol() view returns (string)",
    "function decimals() view returns (uint8)", "function balanceOf(address) view returns (uint256)",
    "function transfer(address,uint256) returns (bool)",
  ];
  const native = new ethers.Contract(NATIVE_ERC20, erc20Abi, alice);
  check((await native.decimals()) === 18n, `native LUXE ERC-20 at ${NATIVE_ERC20}: ${await native.symbol()}, 18 decimals`);
  const nb = await native.balanceOf(alice.address);
  check(nb === (await provider.getBalance(alice.address)), "balanceOf(alice) equals alice's native balance");
  const before = await provider.getBalance(fresh.address);
  rc = await (await native.transfer(fresh.address, 2n * LUXE)).wait();
  check(rc.status === 1 && (await provider.getBalance(fresh.address)) === before + 2n * LUXE,
    "ERC-20 transfer() of native LUXE moves real native LUXE");

  // WETH-style interface: DeFi routers call deposit()/withdraw() on wrapped native coins. For
  // native LUXE both are no-ops that must succeed and cost only gas (app/native_erc20_guard.go).
  const weth = new ethers.Contract(NATIVE_ERC20, ["function deposit() payable", "function withdraw(uint256)"], fresh);
  let b0 = await provider.getBalance(fresh.address);
  rc = await (await weth.deposit({ value: LUXE })).wait();
  check(rc.status === 1 && (await provider.getBalance(fresh.address)) === b0 - rc.gasUsed * rc.gasPrice,
    "WETH-style deposit() of 1 LUXE succeeds and costs only gas");
  b0 = await provider.getBalance(fresh.address);
  rc = await (await weth.withdraw(LUXE)).wait();
  check(rc.status === 1 && (await provider.getBalance(fresh.address)) === b0 - rc.gasUsed * rc.gasPrice,
    "WETH-style withdraw(1 LUXE) succeeds and costs only gas");
  check((await provider.getBalance(NATIVE_ERC20)) === 0n,
    "nothing is left on the native ERC-20 address (the chain's stranded-LUXE watch stays quiet)");

  console.log("== Gas is paid in LUXE");
  const used = rc.gasUsed * rc.gasPrice;
  check(used > 0n, `last tx cost ${ethers.formatEther(used)} LUXE in gas`);

  console.log();
  if (failures) { console.log(`${failures} check(s) FAILED`); process.exit(1); }
  console.log("All Ethereum compatibility checks passed.");
}

main().catch((e) => { console.error(e); process.exit(1); });
