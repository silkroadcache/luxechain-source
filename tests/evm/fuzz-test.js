// Randomized invariant test (I1, I2) against a running local LuxeChain node.
//
// Each round, every wallet sends one random operation concurrently (so several land in the
// same block): native LUXE sends, native ERC-20 transfers, staking-precompile delegations and
// undelegations, funding the probe contract, and probe calls whose precompile work is reverted
// in a sub-call. After every round:
//   I1  total aluxe supply is exactly unchanged (fees go to validators; nothing is minted)
//   I2  for every account: bank balance == eth_getBalance == native ERC-20 balanceOf
//   I2b for every delegator: delegation via Cosmos REST == via the staking precompile
//   and every operation's outcome is as expected: none reverts, except an unstake beyond the
//   staking module's 7-pending-unbondings limit, which must.
//
// Deterministic: SEED reproduces a run.  Usage:
//   (cd tests/evm && npm run test:fuzz)            # 30 rounds x 8 wallets
//   ROUNDS=200 WALLETS=12 SEED=7 npm run test:fuzz # deeper
"use strict";
const L = require("./lib");
const { compile } = require("./compile");
const { ethers, LUXE } = L;

const ROUNDS = Number(process.env.ROUNDS || 30);
const WALLETS = Number(process.env.WALLETS || 8);
const SEED = Number(process.env.SEED || Date.now() % 1e9);

// mulberry32: small, fast, deterministic PRNG.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = prng(SEED);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const randAmount = (max) => (max <= 0n ? 0n : (max * BigInt(Math.floor(rand() * 1_000_000))) / 1_000_000n);

async function main() {
  console.log(`fuzz: ${ROUNDS} rounds x ${WALLETS} wallets, SEED=${SEED}`);
  const provider = L.provider();
  // Counts nonces locally: right after a block, the node's "pending" nonce can briefly lag by one,
  // and these setup transactions are sent back to back.
  const treasury = new ethers.NonceManager(new ethers.Wallet(L.ethKey("treasury"), provider));
  const validator = await L.firstValidator();
  const native = new ethers.Contract(L.NATIVE_ERC20, L.ERC20_ABI, provider);
  const stakingRead = new ethers.Contract(L.STAKING, L.STAKING_ABI, provider);

  // Wallets derived from the seed, so a failing run can be replayed exactly.
  const wallets = Array.from({ length: WALLETS }, (_, i) =>
    new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(`luxechain-fuzz-${SEED}-${i}`)), provider));
  for (const w of wallets) await (await treasury.sendTransaction({ to: w.address, value: 1000n * LUXE })).wait();

  const { PrecompileProbe } = compile("PrecompileProbe.sol");
  const probe = await new ethers.ContractFactory(PrecompileProbe.abi, PrecompileProbe.bytecode, treasury).deploy();
  await probe.waitForDeployment();
  const probeAddr = await probe.getAddress();
  await (await treasury.sendTransaction({ to: probeAddr, value: 100n * LUXE })).wait();

  const accounts = [...wallets.map((w) => w.address), probeAddr];
  const delegated = new Map(wallets.map((w) => [w.address, 0n])); // local view, to pick sane undelegations
  // Cosmos SDK staking allows at most 7 pending unbondings per (delegator, validator); each
  // takes 21 days to mature. Track them so unstaking stays meaningful, and test the limit itself.
  const MAX_UNBONDING_ENTRIES = 7;
  const unbondingEntries = async (addr) => {
    const j = await L.rest(`/cosmos/staking/v1beta1/delegators/${L.luxeAddr(addr)}/unbonding_delegations`);
    return (j?.unbonding_responses || []).reduce((n, u) => n + u.entries.length, 0);
  };
  const entries = new Map(await Promise.all(wallets.map(async (w) => [w.address, await unbondingEntries(w.address)])));
  const initialSupply = await L.totalSupply();
  console.log(`setup done: ${WALLETS} wallets x 1000 LUXE, probe 100 LUXE, supply ${ethers.formatEther(initialSupply)} LUXE\n`);

  const stats = {};
  const count = (k) => (stats[k] = (stats[k] || 0) + 1);
  let failures = 0;

  const ops = [
    ["native send", async (w, bal) => {
      const to = pick(accounts.filter((a) => a !== w.address));
      return w.sendTransaction({ to, value: randAmount(bal / 20n) });
    }],
    ["native ERC-20 transfer", async (w, bal) => {
      const to = pick(accounts.filter((a) => a !== w.address));
      return native.connect(w).transfer(to, randAmount(bal / 20n), { gasLimit: 200_000n });
    }],
    ["stake (precompile)", async (w, bal) => {
      const amt = randAmount(bal / 20n) + 1n;
      const tx = await new ethers.Contract(L.STAKING, L.STAKING_ABI, w).delegate(w.address, validator, amt, { gasLimit: 400_000n });
      tx.onSuccess = () => delegated.set(w.address, delegated.get(w.address) + amt);
      return tx;
    }],
    ["unstake (precompile)", async (w) => {
      const d = delegated.get(w.address);
      if (d === 0n) return null;
      const amt = (randAmount(d) || 1n) > d ? d : randAmount(d) || 1n;
      const atLimit = entries.get(w.address) >= MAX_UNBONDING_ENTRIES;
      const tx = await new ethers.Contract(L.STAKING, L.STAKING_ABI, w).undelegate(w.address, validator, amt, { gasLimit: 400_000n });
      // At the limit the chain must reject it; below the limit it must succeed.
      tx.expectRevert = atLimit;
      tx.label = atLimit ? "unstake at the 7-entry limit (must be rejected)" : "unstake (precompile)";
      tx.onSuccess = () => delegated.set(w.address, delegated.get(w.address) - amt);
      return tx;
    }],
    ["probe: delegate in reverted sub-call", async (w) =>
      probe.connect(w).delegateInRevertedSubcall(validator, LUXE / 10n, { gasLimit: 1_500_000n })],
    ["probe: native transfer in reverted sub-call", async (w) =>
      probe.connect(w).nativeTransferInRevertedSubcall(w.address, LUXE / 10n, { gasLimit: 1_500_000n })],
    ["probe: fund pool in reverted sub-call", async (w) =>
      probe.connect(w).fundPoolInRevertedSubcall(LUXE / 10n, { gasLimit: 1_500_000n })],
    ["fund probe", async (w, bal) => w.sendTransaction({ to: probeAddr, value: randAmount(bal / 50n) })],
  ];

  for (let round = 1; round <= ROUNDS; round++) {
    const sent = await Promise.all(wallets.map(async (w) => {
      const bal = await provider.getBalance(w.address);
      const [name, fn] = pick(ops);
      try {
        const tx = await fn(w, bal);
        if (!tx) return null;
        tx.opName = tx.label || name;
        count(tx.opName);
        return tx;
      } catch (e) {
        count(`${name} (rejected before inclusion)`);
        return null;
      }
    }));
    const problems = [];
    await Promise.all(sent.filter(Boolean).map(async (tx) => {
      let ok;
      try {
        ok = (await tx.wait()).status === 1;
      } catch (e) {
        if (e.code !== "CALL_EXCEPTION") throw e;
        ok = false;
      }
      if (ok && tx.onSuccess) tx.onSuccess();
      // None of these operations should revert, except an unstake at the unbonding limit,
      // which must. Anything else means the test isn't exercising what it claims.
      if (ok === Boolean(tx.expectRevert)) {
        problems.push(`${tx.opName}: ${ok ? "succeeded but should have been rejected" : "reverted unexpectedly"} (${tx.hash})`);
      }
    }));

    // ---- invariants -----------------------------------------------------------------------
    const supply = await L.totalSupply();
    if (supply !== initialSupply) problems.push(`I1 supply ${initialSupply} -> ${supply}`);
    await Promise.all(accounts.map(async (a) => {
      const [bank, evm, erc20] = await Promise.all([L.bankBalance(a), provider.getBalance(a), native.balanceOf(a)]);
      if (!(bank === evm && evm === erc20)) problems.push(`I2 ${a}: bank ${bank} evm ${evm} erc20 ${erc20}`);
    }));
    await Promise.all(wallets.map(async (w) => {
      const [viaRest, viaEvm] = await Promise.all([
        L.restDelegation(w.address, validator),
        stakingRead.delegation(w.address, validator).then((r) => r.balance.amount),
      ]);
      if (viaRest !== viaEvm) problems.push(`I2b ${w.address}: delegation REST ${viaRest} vs precompile ${viaEvm}`);
      if (viaRest !== delegated.get(w.address)) delegated.set(w.address, viaRest); // resync local view
      entries.set(w.address, await unbondingEntries(w.address));
    }));
    if (problems.length) {
      failures++;
      console.log(`round ${round}: FAIL\n  ${problems.join("\n  ")}`);
    } else if (round % 5 === 0 || round === ROUNDS) {
      console.log(`round ${round}/${ROUNDS}: invariants hold (block ${await provider.getBlockNumber()})`);
    }
  }

  const totalOps = Object.entries(stats).filter(([k]) => !k.includes("before inclusion")).reduce((n, [, v]) => n + v, 0);
  console.log("\noperations:");
  for (const [k, v] of Object.entries(stats).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(4)}  ${k}`);
  console.log(`\n${totalOps} operations over ${ROUNDS} rounds; I1, I2, I2b and every operation's outcome checked after each round for ${accounts.length} accounts.`);
  if (failures) { console.log(`${failures} round(s) FAILED. Reproduce with SEED=${SEED}`); process.exit(1); }
  console.log("All invariants held.");
}

main().catch((e) => { console.error(e); process.exit(1); });
