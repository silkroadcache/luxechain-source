// Worst-case block execution time. Run with scripts/bench.sh, which starts a
// dedicated node with CometBFT's Prometheus metrics on.
//
// Each workload fills one block (~29M of the 30M gas limit) with a single kind of expensive
// work. The node reports exactly how long it spent in FinalizeBlock (executing the block) and
// Commit (writing state) for every block, via abci_connection_method_timing_seconds. We match
// those timings to the block each workload landed in, and scale them to a full 30M-gas block.
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ethers, LUXE, ethKey, provider } = require("./lib");
const { compile } = require("./compile");

const METRICS = process.env.METRICS || "http://127.0.0.1:26660/metrics";
const BLOCK_GAS = 30_000_000n;
const TX_GAS = 29_000_000n;
const ROUNDS = Number(process.env.BENCH_ROUNDS || 2);

// ---------- per-block timings from CometBFT's metrics ----------
function parseMetrics(text) {
  const get = (re) => { const m = text.match(re); return m ? Number(m[1]) : NaN; };
  return {
    fbSum: get(/abci_connection_method_timing_seconds_sum\{[^}]*method="finalize_block"[^}]*\} (\S+)/),
    fbCount: get(/abci_connection_method_timing_seconds_count\{[^}]*method="finalize_block"[^}]*\} (\S+)/),
    cSum: get(/abci_connection_method_timing_seconds_sum\{[^}]*method="commit"[^}]*\} (\S+)/),
    cCount: get(/abci_connection_method_timing_seconds_count\{[^}]*method="commit"[^}]*\} (\S+)/),
    height: get(/consensus_latest_block_height\{[^}]*\} (\S+)/),
  };
}
// The n-th FinalizeBlock and the n-th Commit since the node started belong to height
// n + offset (offset is 0 for a node started from genesis; checked below). Whenever a count goes
// up by exactly one between two samples, the change in the matching sum is that block's time.
const finalizeMs = new Map(); // height -> ms
const commitMs = new Map();
let offset = null;
let sampling = true;
async function sampler() {
  let prev = null;
  while (sampling) {
    try {
      const s = parseMetrics(await (await fetch(METRICS)).text());
      if (offset === null && s.fbCount === s.cCount) offset = s.height - s.cCount;
      if (prev && offset !== null) {
        if (s.fbCount - prev.fbCount === 1) finalizeMs.set(s.fbCount + offset, (s.fbSum - prev.fbSum) * 1000);
        if (s.cCount - prev.cCount === 1) commitMs.set(s.cCount + offset, (s.cSum - prev.cSum) * 1000);
      }
      prev = s;
    } catch { /* node busy; try again */ }
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function timingFor(height) {
  for (let i = 0; i < 150; i++) {
    if (finalizeMs.has(height) && commitMs.has(height)) return { finalizeMs: finalizeMs.get(height), commitMs: commitMs.get(height) };
    await new Promise((r) => setTimeout(r, 100));
  }
  return null; // the sampler missed this block (two blocks between samples)
}

// ---------- precompile inputs ----------
const P = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const G2 = [ // EIP-197 generator of G2: x_im, x_re, y_im, y_re
  11559732032986387107991004021392285783925812861821192530917403151452391805634n,
  10857046999023057135944570762232829481370756359578518086990519993285655852781n,
  4082367875863433681332203403145435568316851327593401208105741076214120093531n,
  8495653923123431417604973247489272438418190587263600148770280649306958101930n,
];
const u256 = (x) => ethers.zeroPadValue(ethers.toBeHex(x), 32);
const cat = (...parts) => ethers.concat(parts);
function pairingInput() { // e(G1, G2) * e(-G1, G2) == 1
  return cat(u256(1n), u256(2n), ...G2.map(u256), u256(1n), u256(P - 2n), ...G2.map(u256));
}
function modexpInput(bLen, eHex, mLen) {
  const e = ethers.getBytes(eHex);
  return cat(u256(BigInt(bLen)), u256(BigInt(e.length)), u256(BigInt(mLen)),
    new Uint8Array(bLen).fill(0xaa), e, new Uint8Array(mLen).fill(0xff));
}
function blake2fInput(rounds) {
  const r = new Uint8Array(4); new DataView(r.buffer).setUint32(0, rounds, false);
  return cat(r, new Uint8Array(64).fill(1), new Uint8Array(128).fill(2), new Uint8Array(16), new Uint8Array([1]));
}
function ecrecoverInput() {
  const w = ethers.Wallet.createRandom();
  const digest = ethers.id("bench");
  const sig = w.signingKey.sign(digest);
  return cat(digest, u256(BigInt(sig.v)), sig.r, sig.s);
}
function p256Input() { // RIP-7212: hash, r, s, x, y
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const msg = Buffer.from("bench");
  const der = crypto.sign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" });
  const jwk = publicKey.export({ format: "jwk" });
  const b64 = (s) => Buffer.from(s, "base64url");
  return cat(crypto.createHash("sha256").update(msg).digest(), der.subarray(0, 32), der.subarray(32), b64(jwk.x), b64(jwk.y));
}

async function main() {
  const prov = provider();
  const treasury = new ethers.NonceManager(new ethers.Wallet(ethKey("treasury"), prov));
  const treasuryAddr = await treasury.getAddress();
  sampler();

  const { BlockBench } = compile("BlockBench.sol");
  const bench = await new ethers.ContractFactory(BlockBench.abi, BlockBench.bytecode, treasury).deploy();
  await bench.waitForDeployment();
  const valoper = (await (await fetch("http://127.0.0.1:1317/cosmos/staking/v1beta1/validators")).json()).validators[0].operator_address;

  const bankI = new ethers.Interface(["function balances(address) view returns ((address,uint256)[])"]);
  const stakingI = new ethers.Interface(["function delegation(address,string) view returns (uint256,(string,uint256))"]);
  const distrI = new ethers.Interface(["function delegationTotalRewards(address) view returns ((string,(string,uint256,uint8)[])[],(string,uint256,uint8)[])"]);
  const bech32I = new ethers.Interface(["function hexToBech32(address,string) returns (string)"]);

  // Per-call gas for a precompile: what one call costs, with headroom.
  async function perCall(to, data) {
    const g = await prov.estimateGas({ to, data, from: treasuryAddr });
    return (g * 3n) / 2n + 5000n;
  }
  async function checkReturns(to, data, label) {
    const out = await prov.call({ to, data });
    if (out === "0x") throw new Error(`${label}: precompile returned nothing (bad input?)`);
  }

  const pairing = pairingInput();
  const pairingOut = await prov.call({ to: "0x0000000000000000000000000000000000000008", data: pairing });
  if (BigInt(pairingOut) !== 1n) throw new Error("pairing input is not a valid true pairing");
  const p256 = p256Input();
  const p256Out = await prov.call({ to: "0x0000000000000000000000000000000000000100", data: p256 });
  const ecrec = ecrecoverInput();
  await checkReturns("0x0000000000000000000000000000000000000001", ecrec, "ecrecover");

  const pre = (addr, data, gas) => ({ addr, data, gas });
  const precompiles = {
    "ecrecover (0x01)": pre("0x0000000000000000000000000000000000000001", ecrec, 5_000n),
    "modexp 32B, 256-bit exponent (0x05)": pre("0x0000000000000000000000000000000000000005", modexpInput(32, "0x" + "ff".repeat(32), 32), null),
    "modexp 512B base/modulus (0x05)": pre("0x0000000000000000000000000000000000000005", modexpInput(512, "0x03", 512), null),
    "modexp 64B, 512-bit exponent (0x05)": pre("0x0000000000000000000000000000000000000005", modexpInput(64, "0x" + "ff".repeat(64), 64), null),
    "bn256 scalar mul (0x07)": pre("0x0000000000000000000000000000000000000007", cat(u256(1n), u256(2n), u256(P - 1n)), 10_000n),
    "bn256 pairing, 2 pairs (0x08)": pre("0x0000000000000000000000000000000000000008", pairing, 150_000n),
    "blake2f, 1M rounds (0x09)": pre("0x0000000000000000000000000000000000000009", blake2fInput(1_000_000), 1_000_200n),
    "blake2f, 12 rounds (0x09)": pre("0x0000000000000000000000000000000000000009", blake2fInput(12), 1_000n),
    "p256 verify (0x100)": pre("0x0000000000000000000000000000000000000100", p256, null),
    "bech32 hexToBech32 (0x400)": pre("0x0000000000000000000000000000000000000400", bech32I.encodeFunctionData("hexToBech32", [treasuryAddr, "luxe"]), null),
    "staking delegation (0x800)": pre("0x0000000000000000000000000000000000000800", stakingI.encodeFunctionData("delegation", [treasuryAddr, valoper]), null),
    "distribution rewards (0x801)": pre("0x0000000000000000000000000000000000000801", distrI.encodeFunctionData("delegationTotalRewards", [treasuryAddr]), null),
    "bank balances (0x804)": pre("0x0000000000000000000000000000000000000804", bankI.encodeFunctionData("balances", [treasuryAddr]), null),
  };
  for (const p of Object.values(precompiles)) if (p.gas === null) p.gas = await perCall(p.addr, p.data);

  // ---------- workloads ----------
  const results = [];
  let slotBase = 1n << 200n;
  async function measure(name, send) {
    for (let round = 1; round <= ROUNDS; round++) {
      const tx = await send();
      const rcpt = await tx.wait();
      const t = await timingFor(rcpt.blockNumber);
      const block = await prov.getBlock(rcpt.blockNumber);
      const row = { name, round, height: rcpt.blockNumber, gasUsed: Number(rcpt.gasUsed), txsInBlock: block.transactions.length, status: rcpt.status, ...t };
      results.push(row);
      const tot = t ? t.finalizeMs + t.commitMs : NaN;
      console.log(`${name.padEnd(40)} gas ${String(row.gasUsed).padStart(9)}  finalize ${t?.finalizeMs.toFixed(0).padStart(6)} ms  commit ${t?.commitMs.toFixed(0).padStart(5)} ms  total ${tot.toFixed(0).padStart(6)} ms`);
    }
  }
  const opts = { gasLimit: TX_GAS };

  // Empty blocks, for a baseline.
  const h0 = await prov.getBlockNumber();
  await new Promise((r) => setTimeout(r, 6000));
  for (let h = h0 + 1; h <= h0 + 4; h++) {
    const t = await timingFor(h);
    if (t) results.push({ name: "empty block", round: h - h0, height: h, gasUsed: 0, txsInBlock: 0, ...t });
  }

  await measure("compute (ADD/MUL/JUMP loop)", () => bench.compute(opts));
  await measure("SLOAD missing slots", () => bench.sloadMissing((slotBase += 1n << 40n), opts));
  await measure("SSTORE new slots", () => bench.sstoreNew((slotBase += 1n << 40n), opts));
  // Fill 14,300 consecutive slots (11 blocks of ~1,300 writes), then read them all back cold.
  const existingBase = (slotBase += 1n << 40n);
  for (let k = 0n; k < 11n; k++) await (await bench.sstoreNew(existingBase + k * 1300n, opts)).wait();
  await measure("SLOAD existing slots", () => bench.sloadExisting(existingBase, 14_300n, opts));
  await measure("KECCAK256 over 32 KB", () => bench.keccak(32_768, opts));
  await measure("LOG4 with 1 KB data", () => bench.logs(1024, opts));
  await measure("CREATE 24 KB contracts", () => bench.createBig(24_000, opts));
  for (const [name, p] of Object.entries(precompiles)) {
    await measure(name, () => bench.staticLoop(p.addr, p.data, p.gas, opts));
  }

  // Many small transfers in one block: signature checks and ante handlers per transaction.
  {
    const senders = Array.from({ length: 120 }, () => ethers.Wallet.createRandom().connect(prov));
    const funding = [];
    for (const s of senders) funding.push(await treasury.sendTransaction({ to: s.address, value: 10n * LUXE }));
    await Promise.all(funding.map((t) => t.wait()));
    // Wait for a fresh block, then send all at once so they land in as few blocks as possible.
    const start = await prov.getBlockNumber();
    while ((await prov.getBlockNumber()) === start) await new Promise((r) => setTimeout(r, 100));
    const fee = await prov.getFeeData();
    const sends = [];
    for (const s of senders) {
      const n = await prov.getTransactionCount(s.address);
      for (let i = 0; i < 12; i++) {
        sends.push(s.sendTransaction({ to: treasuryAddr, value: 1n, nonce: n + i, gasLimit: 21_000n,
          maxFeePerGas: fee.maxFeePerGas * 2n, maxPriorityFeePerGas: fee.maxPriorityFeePerGas }));
      }
    }
    const txs = (await Promise.allSettled(sends)).filter((x) => x.status === "fulfilled").map((x) => x.value);
    const rcpts = await Promise.all(txs.map((t) => t.wait().catch(() => null)));
    const heights = [...new Set(rcpts.filter(Boolean).map((r) => r.blockNumber))].sort((a, b) => a - b);
    for (const h of heights) {
      const block = await prov.getBlock(h);
      const t = await timingFor(h);
      const row = { name: "1,440 plain transfers (21k gas each)", round: h, height: h, gasUsed: Number(block.gasUsed), txsInBlock: block.transactions.length, ...t };
      results.push(row);
      console.log(`transfers in block ${h}: ${row.txsInBlock} txs, gas ${row.gasUsed}, finalize ${t?.finalizeMs.toFixed(0)} ms, commit ${t?.commitMs.toFixed(0)} ms`);
    }
  }
  sampling = false;

  // ---------- summary: worst round of each workload, scaled to a full 30M-gas block ----------
  const by = new Map();
  for (const r of results) {
    if (r.finalizeMs === undefined) continue;
    const total = r.finalizeMs + r.commitMs;
    const scaled = r.gasUsed > 1_000_000 ? total * Number(BLOCK_GAS) / r.gasUsed : total;
    const cur = by.get(r.name);
    if (!cur || scaled > cur.scaledMs) by.set(r.name, { ...r, totalMs: total, scaledMs: scaled });
  }
  const rows = [...by.values()].sort((a, b) => b.scaledMs - a.scaledMs);
  console.log("\nWorst round per workload, scaled to a full 30M-gas block (finalize + commit):");
  for (const r of rows) console.log(`${r.name.padEnd(40)} ${r.scaledMs.toFixed(0).padStart(6)} ms   (measured ${r.totalMs.toFixed(0)} ms at ${(r.gasUsed / 1e6).toFixed(1)}M gas, ${r.txsInBlock} tx)`);
  console.log(`p256 verify returned ${p256Out === "0x" ? "nothing (input rejected)" : "a result"}`);
  const out = path.join(process.env.LUXE_HOME || ".", "bench-results.json");
  fs.writeFileSync(out, JSON.stringify({ when: new Date().toISOString(), rows, all: results }, null, 2));
  console.log(`Results: ${out}`);
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
