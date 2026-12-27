// Invariant I4: a reverted EVM call leaves no Cosmos-module side effects, even when it called
// precompiles (staking, distribution, governance, native ERC-20) before reverting, and even when the revert
// happens in a sub-call of a transaction that otherwise succeeds. Also checks the per-tx
// precompile call limit (20) can't be exceeded or wrapped.
//
// Each failure scenario is paired with a positive control proving the same call DOES change
// state when nothing reverts, so a precompile that silently did nothing can't pass.
//
// Usage: (cd tests/evm && npm run test:atomicity)   against `make localnet && make start`.
"use strict";
const L = require("./lib");
const { compile } = require("./compile");
const { ethers, LUXE } = L;

let failures = 0, checks = 0;
function check(cond, msg) {
  checks++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failures++;
}
const GOV_DEPOSIT = 100n * LUXE;
// Explicit gas for the positive controls. A precompile call's cost depends on chain state that can
// change between estimating and executing it (for example, rewards that reached the validator in
// the block in between), and ethers sends the bare estimate. On a fresh chain the first staking
// call could then run out of gas by a few hundred units.
const TX = { gasLimit: 1_000_000n };
const fmt = (v) => `${ethers.formatEther(v)} LUXE`;

async function main() {
  const provider = L.provider();
  // NonceManager: back-to-back transactions; the node's pending nonce can briefly lag after a block.
  const alice = new ethers.NonceManager(new ethers.Wallet(L.ethKey("alice"), provider));
  const recipient = ethers.Wallet.createRandom().address;
  const validator = await L.firstValidator();
  const native = new ethers.Contract(L.NATIVE_ERC20, L.ERC20_ABI, provider);

  const { PrecompileProbe } = compile("PrecompileProbe.sol");
  const probe = await new ethers.ContractFactory(PrecompileProbe.abi, PrecompileProbe.bytecode, alice).deploy();
  await probe.waitForDeployment();
  const probeAddr = await probe.getAddress();
  await (await alice.sendTransaction({ to: probeAddr, value: 400n * LUXE })).wait();
  const proposal = await L.votingProposal();
  console.log(`probe ${probeAddr} funded with 400 LUXE · validator ${validator} · proposal ${proposal}\n`);

  // Everything a precompile call could change, read from both the EVM and the Cosmos side.
  async function snapshot() {
    const [bank, evm, erc20, delRest, delEvm, pool, supply, recip, dep, voted] = await Promise.all([
      L.bankBalance(probeAddr), provider.getBalance(probeAddr), native.balanceOf(probeAddr),
      L.restDelegation(probeAddr, validator), probe.delegatedAmount(validator),
      L.communityPool(), L.totalSupply(), L.bankBalance(recipient),
      L.govDeposit(proposal, probeAddr), L.govVoted(proposal, probeAddr),
    ]);
    return { bank, evm, erc20, delRest, delEvm, pool, supply, recip, dep, voted };
  }
  function consistent(s, label) {
    check(s.bank === s.evm && s.evm === s.erc20, `${label}: probe balance agrees on all 3 views (${fmt(s.bank)})`);
    check(s.delRest === s.delEvm, `${label}: delegation agrees via REST and precompile (${fmt(s.delRest)})`);
  }
  // The community pool also grows each block from fees (2% community tax): allow that drift.
  const POOL_DRIFT = LUXE / 1000n;
  function unchanged(a, b, label) {
    check(b.bank === a.bank, `${label}: probe balance unchanged`);
    check(b.delRest === a.delRest && b.delEvm === a.delEvm, `${label}: delegation unchanged`);
    check(b.recip === a.recip, `${label}: recipient balance unchanged`);
    check(b.pool - a.pool < POOL_DRIFT, `${label}: community pool not funded (drift ${fmt(b.pool - a.pool)})`);
    check(b.dep === a.dep && b.voted === a.voted, `${label}: governance deposit and vote unchanged`);
    check(b.supply === a.supply, `${label}: total supply unchanged`);
    consistent(b, label);
  }

  let s0 = await snapshot();
  consistent(s0, "start");

  console.log("\n== Positive controls (no revert: state MUST change)");
  await (await probe.delegate(validator, 1n * LUXE, TX)).wait();
  let s1 = await snapshot();
  check(s1.delRest - s0.delRest === 1n * LUXE, "delegate(1 LUXE) adds exactly 1 LUXE of delegation");
  check(s0.bank - s1.bank <= 1n * LUXE && s0.bank - s1.bank > (1n * LUXE * 99n) / 100n, "and the probe pays ~1 LUXE for it");
  await (await probe.fundPool(1n * LUXE, TX)).wait();
  let s2 = await snapshot();
  check(s2.pool - s1.pool >= 1n * LUXE, "fundCommunityPool(1 LUXE) adds 1 LUXE to the community pool");
  await (await probe.nativeTransfer(recipient, LUXE / 4n, TX)).wait();
  let s3 = await snapshot();
  check(s3.recip - s2.recip === LUXE / 4n, "native ERC-20 transfer moves 0.25 LUXE");
  check(s3.supply === s0.supply, "supply unchanged by all three");
  consistent(s3, "after controls");

  // Governance controls run on a second proposal, so the scenarios below start from "no vote,
  // no deposit" on the main one and a revert that failed to roll back would show.
  const control = await L.votingProposal();
  // Each deposit must be at least 1% of the minimum deposit (min_deposit_ratio): 100 LUXE.
  await (await probe.govDeposit(control, GOV_DEPOSIT, TX)).wait();
  check(await L.govDeposit(control, probeAddr) === GOV_DEPOSIT, "gov deposit(100 LUXE) is recorded");
  await (await probe.govVote(control, TX)).wait();
  check(await L.govVoted(control, probeAddr), "gov vote() is recorded");

  const scenarios = [
    ["delegate, then revert", "delegateThenRevert", [validator, 1n * LUXE]],
    ["fundCommunityPool, then revert", "fundPoolThenRevert", [1n * LUXE]],
    ["native ERC-20 transfer, then revert", "nativeTransferThenRevert", [recipient, LUXE / 4n]],
    ["value send + delegate, then revert", "valueAndDelegateThenRevert", [recipient, validator, LUXE / 4n]],
    ["gov deposit, then revert", "govDepositThenRevert", [proposal, GOV_DEPOSIT]],
    ["gov vote, then revert", "govVoteThenRevert", [proposal]],
  ];

  console.log("\n== A. Precompile call, then revert: the whole transaction fails");
  for (const [label, method, args] of scenarios) {
    const before = await snapshot();
    const r = await L.sendExpectRevert(probe, method, args);
    check(r.reverted, `${label}: transaction reverted on-chain (${r.hash.slice(0, 12)}…)`);
    unchanged(before, await snapshot(), label);
  }

  console.log("\n== B. Same, inside a reverted sub-call of a transaction that SUCCEEDS");
  for (const [label, method, args] of scenarios) {
    const sub = method.replace("ThenRevert", "InRevertedSubcall");
    const caught = await probe[sub].staticCall(...args);
    const before = await snapshot();
    const rc = await (await probe[sub](...args, { gasLimit: 3_000_000n })).wait();
    check(caught === true && rc.status === 1, `${label} in sub-call: inner reverted, outer succeeded`);
    unchanged(before, await snapshot(), `${label} (sub-call)`);
  }

  console.log("\n== B2. One delegation that sticks, then a reverted sub-call that delegates again");
  {
    const before = await snapshot();
    await (await probe.delegateThenRevertedSubcall(validator, 1n * LUXE, { gasLimit: 3_000_000n })).wait();
    const after = await snapshot();
    check(after.delRest - before.delRest === 1n * LUXE, "exactly 1 LUXE delegated (the reverted second one rolled back)");
    check(after.supply === before.supply, "supply unchanged");
    consistent(after, "B2");
  }

  console.log("\n== C. Precompile call limit (20 per transaction)");
  {
    const amount = LUXE / 100n;
    const before = await snapshot();
    const rc = await (await probe.delegateManyTimes(validator, amount, 300n, { gasLimit: 16_000_000n })).wait();
    const ev = rc.logs.map((l) => { try { return probe.interface.parseLog(l); } catch { return null; } }).find((e) => e?.name === "Delegations");
    const succeeded = ev ? ev.args.succeeded : -1n;
    const after = await snapshot();
    check(succeeded >= 1n && succeeded <= 20n, `300 attempts in one tx: ${succeeded} accepted (limit 20, no wraparound)`);
    check(after.delRest - before.delRest === succeeded * amount,
      `delegation grew by exactly accepted × amount (${fmt(after.delRest - before.delRest)})`);
    check(after.supply === before.supply, "supply unchanged");
    consistent(after, "C");
  }
  {
    const before = await snapshot();
    const rc = await (await probe.delegateManyInRevertedSubcall(validator, LUXE / 100n, 15n, { gasLimit: 15_000_000n })).wait();
    check(rc.status === 1, "15 delegations inside a reverted sub-call: outer succeeded");
    unchanged(before, await snapshot(), "15 delegations (sub-call)");
  }

  console.log(`\n${checks - failures}/${checks} checks passed.`);
  if (failures) { console.log(`${failures} check(s) FAILED`); process.exit(1); }
  console.log("Invariant I4 holds: reverted EVM calls left no Cosmos-side effects.");
}

main().catch((e) => { console.error(e); process.exit(1); });
