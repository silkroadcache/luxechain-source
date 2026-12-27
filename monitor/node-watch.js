#!/usr/bin/env node
// LuxeChain node watcher: run every minute (deploy/monitoring/luxe-watch.timer). No dependencies.
// Checks the node it points at and sends an alert when a check starts failing and when it
// recovers (never the same alert twice in a row). See deploy/monitoring/README.md.
//
// Environment:
//   RPC_URL         CometBFT RPC            (default http://127.0.0.1:26657)
//   API_URL         Cosmos REST             (default http://127.0.0.1:1317)
//   STATE_FILE      remembers the last height and which alerts are firing (default ./node-watch-state.json)
//   ALERT_URL       where to send alerts: a Discord or Slack webhook, or an ntfy.sh topic URL.
//                   Unset = print only (handy for testing).
//   NODE_NAME       name shown in alerts (default: the node's moniker)
//   MIN_PEERS       alert below this many peers (default 2; 0 turns the check off)
//   STALL_SECONDS   alert if no new block for this long (default 60)
//   VALIDATOR_ADDR  this node's validator consensus address (hex, `luxechaind comet show-address`
//                   prints the bech32 form; the hex form is in /status as validator_info.address).
//                   Set it on validators: alerts if it missed blocks recently. Unset on other nodes.
//   MISSED_MAX      alert if the validator missed more than this many of the last 20 blocks (default 5)
//   DATA_DIR        directory whose disk to watch (default: current directory)
//   DISK_MIN_FREE_PCT  alert below this much free disk (default 10)
//   GAS_WATCH       wallets that must not run out of gas, separated by ";", each written as
//                   name,address,JSON-RPC URL,minimum,coin   for example
//                   Bridge delivery on Base,0x7ed5...,https://mainnet.base.org,0.0001,ETH
//                   Read every GAS_WATCH_MINUTES (default 10). Three failed reads in a row also alert.
"use strict";
const fs = require("node:fs");

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const CFG = {
  rpc: env("RPC_URL", "http://127.0.0.1:26657").replace(/\/$/, ""),
  api: env("API_URL", "http://127.0.0.1:1317").replace(/\/$/, ""),
  stateFile: env("STATE_FILE", "node-watch-state.json"),
  alertUrl: env("ALERT_URL", ""),
  name: env("NODE_NAME", ""),
  minPeers: Number(env("MIN_PEERS", "2")),
  stallSeconds: Number(env("STALL_SECONDS", "60")),
  validator: env("VALIDATOR_ADDR", "").toUpperCase(),
  missedMax: Number(env("MISSED_MAX", "5")),
  dataDir: env("DATA_DIR", "."),
  diskMinFreePct: Number(env("DISK_MIN_FREE_PCT", "10")),
  gasMinutes: Number(env("GAS_WATCH_MINUTES", "10")),
  gas: env("GAS_WATCH", "").split(";").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [name, address, url, min, coin] = x.split(",").map((y) => y.trim());
    if (!/^0x[0-9a-fA-F]{40}$/.test(address || "") || !/^https?:/.test(url || "") || !(Number(min) > 0) || !coin) throw new Error(`GAS_WATCH entry not understood: ${x}`);
    return { name, address, url, min: Number(min), coin };
  }),
};
const SUPPLY = 10n ** 27n; // 1,000,000,000 LUXE in aluxe
const DANGER_EVENTS = ["luxe_supply_cap_exceeded", "luxe_native_erc20_stranded"];
const WINDOW = 20; // blocks checked for missed signatures

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`);
  return r.json();
}
const rpc = async (path) => (await get(`${CFG.rpc}${path}`)).result;

async function balanceOf(w) {
  const r = await fetch(w.url, {
    method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [w.address, "latest"] }),
  });
  const j = await r.json();
  if (!/^0x[0-9a-f]+$/i.test(j.result || "")) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return Number(BigInt(j.result)) / 1e18;
}

/** Gas wallets. Between reads, the last result stands, so an alert doesn't clear and fire again. */
async function checkGas(state, problems, info, now) {
  state.gas = state.gas || {};
  for (const w of CFG.gas) {
    const id = `${w.address.toLowerCase()}@${new URL(w.url).host}`;
    const g = (state.gas[id] = state.gas[id] || { at: 0, fails: 0 });
    if (now - g.at >= CFG.gasMinutes * 60000 - 5000 || g.fails) {
      try { g.balance = await balanceOf(w); g.at = now; g.fails = 0; } catch (e) { g.fails++; g.error = e.message; }
    }
    if (g.balance !== undefined && g.balance < w.min) {
      problems[`gas-${id}`] = `${w.name} is low on gas: ${g.balance.toPrecision(3)} ${w.coin} left, alert level ${w.min} ${w.coin}. Top up ${w.address}; until then transfers may wait, but no LUXE is lost`;
    }
    if (g.fails >= 3) problems[`gasRead-${id}`] = `can't read the balance of ${w.name} (${g.error})`;
    (info.gas = info.gas || []).push(`${w.name} ${g.balance ?? "?"} ${w.coin}`);
  }
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(CFG.stateFile, "utf8")); } catch { return { firing: {} }; }
}
function saveState(s) {
  const tmp = CFG.stateFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, CFG.stateFile);
}

/** Runs every check. Returns { problems: {key: message}, info, state } without sending anything. */
async function check(state, now = Date.now()) {
  const problems = {}, gasInfo = {};
  await checkGas(state, problems, gasInfo, now); // first, so it also runs while the node is down
  let status;
  try {
    status = await rpc("/status");
  } catch (e) {
    problems.rpc = `node RPC not answering (${e.message})`;
    return { problems, info: gasInfo, state };
  }
  const height = Number(status.sync_info.latest_block_height);
  const name = CFG.name || status.node_info.moniker;
  const info = { ...gasInfo, name, height, network: status.node_info.network };

  // New blocks: compare with the height seen last time.
  if (state.lastHeight === undefined || height > state.lastHeight) {
    state.lastHeight = height;
    state.lastHeightAt = now;
  } else if (now - state.lastHeightAt > CFG.stallSeconds * 1000) {
    problems.stall = `no new block for ${Math.round((now - state.lastHeightAt) / 1000)} s (stuck at ${height})`;
  }
  if (status.sync_info.catching_up) problems.sync = `still catching up (at ${height})`;

  if (CFG.minPeers > 0) {
    try {
      const n = Number((await rpc("/net_info")).n_peers);
      if (n < CFG.minPeers) problems.peers = `only ${n} peer(s), want at least ${CFG.minPeers}`;
    } catch (e) { problems.peers = `can't read peers (${e.message})`; }
  }

  if (CFG.validator) {
    let missed = 0;
    const from = Math.max(1, height - WINDOW + 1);
    for (let h = from; h <= height; h++) {
      const sigs = (await rpc(`/commit?height=${h}`)).signed_header.commit.signatures;
      if (!sigs.some((s) => s.block_id_flag === 2 && (s.validator_address || "").toUpperCase() === CFG.validator)) missed++;
    }
    info.missed = missed;
    if (missed > CFG.missedMax) problems.signing = `validator missed ${missed} of the last ${height - from + 1} blocks`;
  }

  // Danger events, in every block since the last check (at most 100 per run).
  const start = Math.max(state.lastEventHeight ? state.lastEventHeight + 1 : height, height - 99);
  for (let h = start; h <= height; h++) {
    const r = await rpc(`/block_results?height=${h}`);
    const events = [...(r.finalize_block_events || []), ...(r.txs_results || []).flatMap((t) => t.events || [])];
    const hit = events.find((e) => DANGER_EVENTS.includes(e.type));
    if (hit) problems[`event-${hit.type}`] = `${hit.type} at height ${h}: stop and follow the runbook`;
  }
  state.lastEventHeight = height;

  try {
    const j = await get(`${CFG.api}/cosmos/bank/v1beta1/supply/by_denom?denom=aluxe`);
    const supply = BigInt(j.amount.amount);
    info.supplyOk = supply === SUPPLY;
    if (supply !== SUPPLY) problems.supply = `total supply is ${supply} aluxe, expected exactly ${SUPPLY}`;
  } catch (e) { problems.supplyRead = `can't read total supply (${e.message})`; }

  try {
    const s = fs.statfsSync(CFG.dataDir);
    const freePct = (Number(s.bavail) / Number(s.blocks)) * 100;
    info.diskFreePct = Math.round(freePct * 10) / 10;
    if (freePct < CFG.diskMinFreePct) problems.disk = `only ${info.diskFreePct}% disk free on ${CFG.dataDir}`;
  } catch (e) { problems.diskRead = `can't read disk usage (${e.message})`; }

  return { problems, info, state };
}

async function send(text) {
  if (!CFG.alertUrl) return;
  const u = new URL(CFG.alertUrl);
  const isNtfy = u.hostname === "ntfy.sh" || u.hostname.startsWith("ntfy.");
  const body = isNtfy ? text : JSON.stringify({ content: text, text }); // Discord reads content, Slack reads text
  const r = await fetch(CFG.alertUrl, {
    method: "POST",
    headers: { "Content-Type": isNtfy ? "text/plain" : "application/json" },
    body,
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`alert endpoint answered HTTP ${r.status}`);
}

async function main() {
  const state = loadState();
  state.firing = state.firing || {};
  const { problems, info } = await check(state);
  const who = info.name || CFG.rpc;
  const messages = [];
  for (const [k, msg] of Object.entries(problems)) {
    if (!state.firing[k]) messages.push(`🔴 ${who}: ${msg}`);
    state.firing[k] = msg;
  }
  for (const k of Object.keys(state.firing)) {
    if (!(k in problems)) { messages.push(`✅ ${who}: resolved (${state.firing[k]})`); delete state.firing[k]; }
  }
  saveState(state);
  const summary = Object.keys(problems).length ? `${Object.keys(problems).length} problem(s)` : "all checks OK";
  console.log(`${new Date().toISOString()} ${who} height=${info.height ?? "?"} ${summary}${info.gas ? ` | ${info.gas.join(", ")}` : ""}`);
  for (const m of messages) {
    console.log(m);
    await send(m).catch((e) => console.error(`could not send alert: ${e.message}`));
  }
  process.exitCode = Object.keys(problems).length ? 1 : 0;
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 2; });
module.exports = { check };
