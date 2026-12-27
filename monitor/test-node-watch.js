// Tests monitor/node-watch.js against a running local network (make localnet && make start),
// with a local stand-in for the alert webhook and a stub node for the "bad chain" cases.
// Run: node monitor/test-node-watch.js
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { execFileSync, spawn } = require("node:child_process");

const WATCH = path.join(__dirname, "node-watch.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "node-watch-"));
const received = [];
let passed = 0;
const ok = (cond, name) => {
  if (!cond) { console.error(`  FAIL  ${name}`); process.exitCode = 1; throw new Error(name); }
  console.log(`  PASS  ${name}`); passed++;
};

// Stand-in for a Discord/Slack webhook: records every alert body.
const hook = http.createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { received.push(JSON.parse(b)); res.end("ok"); });
});
// A fake node that reports a danger event and the wrong supply.
const stub = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const reply = (result) => res.end(JSON.stringify({ result }));
  if (u.pathname === "/status") return reply({ node_info: { moniker: "stub", network: "luxechain-local-1" }, sync_info: { latest_block_height: "10", catching_up: false } });
  if (u.pathname === "/net_info") return reply({ n_peers: "5" });
  if (u.pathname === "/block_results") return reply({ finalize_block_events: [{ type: "luxe_supply_cap_exceeded", attributes: [] }], txs_results: [] });
  if (u.pathname.startsWith("/cosmos/bank")) return res.end(JSON.stringify({ amount: { denom: "aluxe", amount: "1000000000000000000000000001" } }));
  res.statusCode = 404; res.end("{}");
});

// Runs the watcher as a separate process. Asynchronous on purpose: the webhook stand-in lives in
// this process and must keep answering while the watcher sends to it.
function run(env, stateName = "state.json") {
  const before = received.length;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WATCH], {
      env: { ...process.env, STATE_FILE: path.join(tmp, stateName), ALERT_URL: `http://127.0.0.1:${hook.address().port}/hook`, MIN_PEERS: "0",
        DISK_MIN_FREE_PCT: "0", ...env }, // disk checked on its own below, so a full test machine doesn't fail the rest
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out, alerts: () => received.slice(before).map((a) => a.content) }));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await new Promise((r) => hook.listen(0, "127.0.0.1", r));
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const status = JSON.parse(execFileSync("curl", ["-s", "http://127.0.0.1:26657/status"], { encoding: "utf8" })).result;
  const myAddr = status.validator_info.address;

  let r = await run({ VALIDATOR_ADDR: myAddr });
  ok(r.code === 0 && r.alerts().length === 0, "healthy validator: all checks pass, no alert sent");

  r = await run({ MIN_PEERS: "3" }, "peers.json");
  ok(r.code === 1 && r.alerts().some((a) => /only 0 peer/.test(a)), "too few peers: alert sent");
  await sleep(300);
  r = await run({ MIN_PEERS: "3" }, "peers.json");
  ok(r.alerts().length === 0, "same problem next minute: no repeat alert");
  r = await run({ MIN_PEERS: "0" }, "peers.json");
  ok(r.code === 0 && r.alerts().some((a) => /resolved/.test(a) && /peer/.test(a)), "problem gone: one 'resolved' message");

  r = await run({ VALIDATOR_ADDR: "0".repeat(40) }, "sign.json");
  ok(r.alerts().some((a) => /validator missed \d+ of the last/.test(a)), "validator not signing: alert sent");

  r = await run({ DISK_MIN_FREE_PCT: "100" }, "disk.json");
  ok(r.alerts().some((a) => /disk free/.test(a)), "low disk: alert sent");

  fs.writeFileSync(path.join(tmp, "stall.json"), JSON.stringify({ firing: {}, lastHeight: 10 ** 9, lastHeightAt: Date.now() - 120_000 }));
  r = await run({ STALL_SECONDS: "60" }, "stall.json");
  ok(r.alerts().some((a) => /no new block for \d+ s/.test(a)), "chain stalled: alert sent");

  r = await run({ RPC_URL: "http://127.0.0.1:9" }, "down.json");
  ok(r.code === 1 && r.alerts().some((a) => /RPC not answering/.test(a)), "node down: alert sent");

  const base = `http://127.0.0.1:${stub.address().port}`;
  r = await run({ RPC_URL: base, API_URL: base }, "danger.json");
  const a = r.alerts();
  ok(a.some((x) => /luxe_supply_cap_exceeded at height 10/.test(x)), "danger event in a block: alert sent");
  ok(a.some((x) => /total supply is 1000000000000000000000000001 aluxe/.test(x)), "supply not exactly 1,000,000,000 LUXE: alert sent");

  r = await run({ VALIDATOR_ADDR: myAddr, ALERT_URL: "" }, "quiet.json");
  ok(r.code === 0 && /all checks OK/.test(r.out), "without ALERT_URL it prints a status line instead");
  console.log(`Node watcher test: ${passed} checks passed.`);
}

main().catch((e) => { if (!process.exitCode) { console.error(e); process.exitCode = 1; } })
  .finally(() => { hook.close(); stub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
