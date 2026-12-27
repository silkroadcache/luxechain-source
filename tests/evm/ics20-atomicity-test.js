// Invariant I4 for the ICS-20 precompile (0x802): an IBC transfer started from the EVM and then
// reverted, in the same frame or in a reverted sub-call of a transaction that succeeds, must
// leave no escrow, no packet (send sequence unchanged) and no balance change. A positive
// control proves the same call does escrow and send a packet when nothing reverts.
//
// Needs a live IBC channel, so it runs inside scripts/ibc-test.sh against luxechain-a:
//   RPC, API, LUXE_HOME, KEY, CHANNEL, RECEIVER are set by that script.
"use strict";
const L = require("./lib");
const { compile } = require("./compile");
const { ethers, LUXE } = L;

const CHANNEL = process.env.CHANNEL || "channel-0";
const RECEIVER = process.env.RECEIVER;
const KEY = process.env.KEY || "user";
let failures = 0, checks = 0;
function check(cond, msg) {
  checks++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${msg}`);
  if (!cond) failures++;
}

async function main() {
  if (!RECEIVER) throw new Error("RECEIVER (a bech32 address on the counterparty chain) is required");
  const provider = L.provider();
  // NonceManager: back-to-back transactions; the node's pending nonce can briefly lag after a block.
  const owner = new ethers.NonceManager(new ethers.Wallet(L.ethKey(KEY), provider));
  const { PrecompileProbe } = compile("PrecompileProbe.sol");
  const probe = await new ethers.ContractFactory(PrecompileProbe.abi, PrecompileProbe.bytecode, owner).deploy();
  await probe.waitForDeployment();
  const probeAddr = await probe.getAddress();
  await (await owner.sendTransaction({ to: probeAddr, value: 10n * LUXE })).wait();

  const timeout = () => BigInt(Date.now() + 10 * 60 * 1000) * 1_000_000n; // 10 minutes, in ns
  async function snapshot() {
    const [bank, escrow, seq, supply] = await Promise.all([
      L.bankBalance(probeAddr),
      L.rest(`/ibc/apps/transfer/v1/total_escrow/${L.DENOM}`).then((j) => BigInt(j.amount.amount)),
      L.rest(`/ibc/core/channel/v1/channels/${CHANNEL}/ports/transfer/next_sequence_send`).then((j) => BigInt(j.next_sequence_send)),
      L.totalSupply(),
    ]);
    return { bank, escrow, seq, supply };
  }
  function unchanged(a, b, label) {
    check(b.bank === a.bank, `${label}: probe balance unchanged`);
    check(b.escrow === a.escrow, `${label}: escrow unchanged`);
    check(b.seq === a.seq, `${label}: no packet sent (send sequence still ${b.seq})`);
    check(b.supply === a.supply, `${label}: total supply unchanged`);
  }

  const amount = LUXE;
  const args = () => [CHANNEL, amount, RECEIVER, timeout()];

  console.log("== ICS-20 precompile: positive control (no revert: escrow and packet MUST happen)");
  let before = await snapshot();
  await (await probe.ics20Transfer(...args(), { gasLimit: 3_000_000n })).wait();
  let after = await snapshot();
  check(after.escrow - before.escrow === amount, "transfer() escrows exactly 1 LUXE");
  check(after.seq === before.seq + 1n, "and sends one packet");
  check(after.supply === before.supply, "supply unchanged");

  console.log("== ICS-20 transfer, then revert: the whole transaction fails");
  before = await snapshot();
  const r = await L.sendExpectRevert(probe, "ics20TransferThenRevert", args());
  check(r.reverted, `transaction reverted on-chain (${r.hash.slice(0, 12)}…)`);
  unchanged(before, await snapshot(), "ICS-20 transfer, then revert");

  console.log("== Same, inside a reverted sub-call of a transaction that SUCCEEDS");
  before = await snapshot();
  const rc = await (await probe.ics20TransferInRevertedSubcall(...args(), { gasLimit: 3_000_000n })).wait();
  check(rc.status === 1, "inner reverted, outer succeeded");
  unchanged(before, await snapshot(), "ICS-20 transfer (sub-call)");

  console.log(`${checks - failures}/${checks} ICS-20 atomicity checks passed.`);
  if (failures) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
