// Tests the gas-wallet alert of node-watch.js with a stand-in node, wallet RPC and alert receiver.
// Needs no network. Run: node monitor/test-gas-watch.js
"use strict";
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), http = require("node:http"), assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const A = "0x7ed5C90a38d46b488991294bFE08BfE077fD57bA";
const got = []; let wei = 4n * 10n ** 14n, down = false, nodeDown = false;
const server = http.createServer((q, r) => {
  let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => {
    const u = q.url.split("?")[0], j = (x) => r.end(JSON.stringify(x));
    if (u === "/alert") { got.push(JSON.parse(b).content); return r.end("ok"); }
    if (u === "/eth") return down ? (r.statusCode = 503, j({})) : j({ result: "0x" + wei.toString(16) });
    if (nodeDown) { r.statusCode = 500; return r.end(); }
    if (u === "/status") return j({ result: { node_info: { moniker: "stub", network: "x" }, sync_info: { latest_block_height: "10", catching_up: false } } });
    if (u === "/block_results") return j({ result: {} });
    if (u.startsWith("/cosmos/bank")) return j({ amount: { amount: (10n ** 27n).toString() } });
    r.statusCode = 404; r.end("{}");
  });
});
const state = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gas-watch-")), "s.json");
const run = (extra = {}) => new Promise((done) => {
  const at = `http://127.0.0.1:${server.address().port}`, n = got.length; let out = "";
  const c = spawn(process.execPath, [path.join(__dirname, "node-watch.js")], { env: { ...process.env, RPC_URL: at, API_URL: at, STATE_FILE: state, ALERT_URL: `${at}/alert`, MIN_PEERS: "0", STALL_SECONDS: "9999", DISK_MIN_FREE_PCT: "0", GAS_WATCH_MINUTES: "0", GAS_WATCH: `Bridge delivery on Base,${A},${at}/eth,0.0001,ETH`, ...extra } });
  c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d)); c.on("close", (code) => done({ code, out, alerts: got.slice(n) }));
});
server.listen(0, "127.0.0.1", async () => {
  const ok = (n) => console.log(`  PASS  ${n}`);
  try {
    let r = await run(); assert.deepEqual([r.code, r.alerts.length], [0, 0]); assert.match(r.out, /Bridge delivery on Base 0\.0004 ETH/); ok("enough gas: quiet, balance logged");
    wei = 5n * 10n ** 13n; r = await run(); assert.equal(r.alerts.length, 1); assert.match(r.alerts[0], /low on gas: 0\.0000500 ETH left/); assert.ok(r.alerts[0].includes(A)); ok("low: one alert with the balance and address");
    r = await run(); assert.deepEqual([r.code, r.alerts.length], [1, 0]); ok("still low: not repeated");
    down = true; r = await run(); assert.equal(r.alerts.length, 0); await run(); r = await run(); assert.equal(r.alerts.length, 1); assert.match(r.alerts[0], /can't read the balance/); ok("three failed reads in a row alert, the low alert doesn't flap");
    down = false; wei = 10n ** 15n; r = await run(); assert.equal(r.alerts.length, 2); assert.ok(r.alerts.every((x) => x.startsWith("✅"))); ok("topped up: resolved");
    wei = 0n; r = await run({ GAS_WATCH_MINUTES: "10" }); assert.equal(r.alerts.length, 0); ok("reads only every GAS_WATCH_MINUTES");
    nodeDown = true; r = await run(); assert.equal(r.alerts.length, 2); ok("an empty wallet still alerts while the node is down"); nodeDown = false;
    r = await run({ GAS_WATCH: "nonsense" }); assert.equal(r.code, 1); assert.match(r.out, /not understood/); ok("a bad setting is refused");
    r = await run({ GAS_WATCH: "" }); assert.ok(!r.out.includes(" | Bridge")); ok("off when not set");
  } catch (e) { console.error("  FAIL", e.message); process.exitCode = 1; }
  server.close();
});
