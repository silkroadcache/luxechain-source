// Mempool test (Cosmos EVM v0.7 Krakatoa app-side mempool) against a running local network.
//
// Wallets send several transactions at once, and they can reach the node out of order. The
// mempool must hold a transaction whose nonce is ahead (a "nonce gap") and run it once the
// missing nonce arrives, instead of rejecting it. Also checks that a replacement with a higher
// fee takes the place of a pending transaction, and that a stale nonce is refused.
const { ethers, LUXE, ethKey, provider } = require("./lib");

let failed = 0;
function check(ok, msg) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`);
  if (!ok) failed++;
}

async function waitFor(fn, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function main() {
  const rpc = provider();
  const alice = new ethers.Wallet(ethKey("alice"), rpc);
  const to = ethers.Wallet.createRandom().address;
  const { chainId } = await rpc.getNetwork();
  const fee = await rpc.getFeeData();
  const base = { to, chainId, type: 2, gasLimit: 21_000n, maxFeePerGas: fee.maxFeePerGas * 2n, maxPriorityFeePerGas: fee.maxPriorityFeePerGas ?? 1n };

  console.log("== Nonce gap: nonces n+2, n+1, then n");
  const n = await rpc.getTransactionCount(alice.address, "pending");
  const signed = [];
  for (let i = 0; i < 3; i++) signed.push(await alice.signTransaction({ ...base, nonce: n + i, value: LUXE / 100n }));
  const hashes = [];
  for (const i of [2, 1]) hashes[i] = await rpc.send("eth_sendRawTransaction", [signed[i]]);
  check(hashes[2] && hashes[1], "transactions with a nonce gap are accepted into the mempool, not rejected");
  await new Promise((r) => setTimeout(r, 3000));
  const stillWaiting = (await rpc.getTransactionCount(alice.address, "latest")) === n;
  check(stillWaiting, "they wait while nonce n is missing (nothing runs out of order)");
  hashes[0] = await rpc.send("eth_sendRawTransaction", [signed[0]]);
  const allMined = await waitFor(async () => (await rpc.getTransactionCount(alice.address, "latest")) === n + 3);
  check(allMined, "once nonce n arrives, all three run, in nonce order");
  const receipts = await Promise.all(hashes.map((h) => rpc.getTransactionReceipt(h)));
  check(receipts.every((r) => r && r.status === 1), "all three receipts succeeded");
  check(ethers.formatEther(await rpc.getBalance(to)) === "0.03", "recipient received exactly 3 x 0.01 LUXE");

  console.log("== Replacement and stale nonces");
  const m = await rpc.getTransactionCount(alice.address, "pending");
  // Hold nonce m+1 behind a gap, then replace it with a higher fee before filling the gap.
  const low = await alice.signTransaction({ ...base, nonce: m + 1, value: 1n });
  const high = await alice.signTransaction({
    ...base, nonce: m + 1, value: 2n, maxFeePerGas: base.maxFeePerGas * 2n, maxPriorityFeePerGas: base.maxPriorityFeePerGas * 2n + 1n,
  });
  await rpc.send("eth_sendRawTransaction", [low]);
  const highHash = await rpc.send("eth_sendRawTransaction", [high]);
  await rpc.send("eth_sendRawTransaction", [await alice.signTransaction({ ...base, nonce: m, value: 1n })]);
  const done = await waitFor(async () => (await rpc.getTransactionCount(alice.address, "latest")) === m + 2);
  const r = done && (await rpc.getTransactionReceipt(highHash));
  check(Boolean(r && r.status === 1), "a higher-fee replacement takes the pending transaction's place");

  let staleRefused = false;
  try {
    await rpc.send("eth_sendRawTransaction", [await alice.signTransaction({ ...base, nonce: m, value: 1n })]);
  } catch {
    staleRefused = true;
  }
  check(staleRefused, "a transaction reusing an already-used nonce is refused");

  console.log(failed ? `\n${failed} check(s) failed.` : "\nAll mempool checks passed.");
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
