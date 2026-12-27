// Shared helpers for the end-to-end EVM tests against a running local LuxeChain node.
"use strict";
const { ethers } = require("ethers");
const { execFileSync } = require("child_process");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const RPC = process.env.RPC || "http://127.0.0.1:8545";
const API = process.env.API || "http://127.0.0.1:1317";
const BIN = process.env.LUXECHAIND || path.join(ROOT, "build/luxechaind");
const HOME = process.env.LUXE_HOME || path.join(ROOT, ".localnet");
const DENOM = "aluxe";
const LUXE = 10n ** 18n;
const NATIVE_ERC20 = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const STAKING = "0x0000000000000000000000000000000000000800";

const STAKING_ABI = [
  "function delegate(address delegatorAddress, string validatorAddress, uint256 amount) returns (bool)",
  "function undelegate(address delegatorAddress, string validatorAddress, uint256 amount) returns (int64)",
  "function delegation(address delegatorAddress, string validatorAddress) view returns (uint256 shares, tuple(string denom, uint256 amount) balance)",
];
const ERC20_ABI = [
  "function transfer(address to, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];

// ---- bech32 (BIP-173), to turn 0x addresses into luxe1 addresses for REST queries ----
const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i];
  }
  return chk;
}
function bech32(hrp, hexAddr) {
  const bytes = ethers.getBytes(hexAddr);
  const data = [];
  let acc = 0, bits = 0;
  for (const v of bytes) {
    acc = (acc << 8) | v; bits += 8;
    while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const pm = polymod([...exp, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...chk].map((d) => B32[d]).join("");
}
const luxeAddr = (hex) => bech32("luxe", hex);

// ---- node access ------------------------------------------------------------------------
async function rest(p) {
  const r = await fetch(API + p);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`REST ${p}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function bankBalance(hex) {
  const j = await rest(`/cosmos/bank/v1beta1/balances/${luxeAddr(hex)}/by_denom?denom=${DENOM}`);
  return BigInt(j?.balance?.amount ?? 0);
}
async function totalSupply() {
  const j = await rest(`/cosmos/bank/v1beta1/supply/by_denom?denom=${DENOM}`);
  return BigInt(j.amount.amount);
}
async function restDelegation(hex, valoper) {
  const j = await rest(`/cosmos/staking/v1beta1/validators/${valoper}/delegations/${luxeAddr(hex)}`);
  return BigInt(j?.delegation_response?.balance?.amount ?? 0);
}
async function communityPool() {
  const j = await rest("/cosmos/distribution/v1beta1/community_pool");
  const c = (j.pool || []).find((x) => x.denom === DENOM);
  return c ? BigInt(c.amount.split(".")[0]) : 0n; // DecCoin: whole aluxe is precise enough
}
async function firstValidator() {
  const j = await rest("/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED");
  return j.validators[0].operator_address;
}
function ethKey(name) {
  return "0x" + execFileSync(BIN, ["keys", "unsafe-export-eth-key", name, "--keyring-backend", "test", "--home", HOME],
    { encoding: "utf8" }).trim();
}

/** Sends a tx that is expected to revert on-chain. A fixed gas limit skips estimation (which
 *  would refuse to broadcast it), so the revert is executed and recorded in a block. */
async function sendExpectRevert(contract, method, args, gasLimit = 3_000_000n) {
  const tx = await contract[method](...args, { gasLimit });
  try {
    await tx.wait();
    return { reverted: false, hash: tx.hash };
  } catch (e) {
    if (e.code === "CALL_EXCEPTION" && e.receipt) return { reverted: true, hash: tx.hash, receipt: e.receipt };
    throw e;
  }
}

/** Runs a luxechaind CLI command against the local node and returns its JSON output. */
function cli(args) {
  return JSON.parse(execFileSync(BIN, [...args, "--home", HOME, "-o", "json"], { encoding: "utf8" }));
}
/** A text proposal, submitted with the full minimum deposit so it is in its voting period. */
async function votingProposal(from = "treasury") {
  const params = await rest("/cosmos/gov/v1/params/deposit");
  const min = params.params.min_deposit.find((c) => c.denom === DENOM).amount;
  const file = path.join(require("os").tmpdir(), `luxe-prop-${process.pid}.json`);
  require("fs").writeFileSync(file, JSON.stringify({
    messages: [], metadata: "atomicity-probe", deposit: `${min}${DENOM}`, title: "Atomicity probe", summary: "test-only text proposal",
  }));
  const out = cli(["tx", "gov", "submit-proposal", file, "--from", from, "--keyring-backend", "test",
    "--chain-id", "luxechain-local-1", "--gas", "400000", "--gas-prices", `10000000000${DENOM}`, "-y"]);
  if (out.code) throw new Error(`submit-proposal: ${out.raw_log}`);
  for (let i = 0; i < 30; i++) {
    const tx = await rest(`/cosmos/tx/v1beta1/txs/${out.txhash}`).catch(() => null);
    if (tx?.tx_response) {
      if (tx.tx_response.code) throw new Error(`submit-proposal failed: ${tx.tx_response.raw_log}`);
      const ev = tx.tx_response.events.find((e) => e.type === "submit_proposal");
      return BigInt(ev.attributes.find((a) => a.key === "proposal_id").value);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("submit-proposal: tx not found");
}
async function govDeposit(id, hex) {
  const j = await rest(`/cosmos/gov/v1/proposals/${id}/deposits/${luxeAddr(hex)}`).catch(() => null);
  const c = (j?.deposit?.amount || []).find((x) => x.denom === DENOM);
  return c ? BigInt(c.amount) : 0n;
}
async function govVoted(id, hex) {
  const j = await rest(`/cosmos/gov/v1/proposals/${id}/votes/${luxeAddr(hex)}`).catch(() => null);
  return Boolean(j?.vote);
}

function provider() {
  return new ethers.JsonRpcProvider(RPC, undefined, { polling: true, pollingInterval: 400 });
}

module.exports = {
  ethers, LUXE, DENOM, NATIVE_ERC20, STAKING, STAKING_ABI, ERC20_ABI,
  luxeAddr, rest, bankBalance, totalSupply, restDelegation, communityPool, firstValidator, ethKey,
  sendExpectRevert, provider, cli, votingProposal, govDeposit, govVoted,
};
