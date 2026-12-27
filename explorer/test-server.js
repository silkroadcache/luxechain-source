// Security tests for the explorer proxy. Starts a fake node that records every request
// it receives, runs the explorer against it, and checks that only read-only requests to
// the configured node ever get through.   Usage: node explorer/test-server.js
"use strict";
const http = require("http");
const { spawn } = require("child_process");
const path = require("path");

const FAKE_PORT = 39001, PORT = 39002;
const seen = [];
const fake = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => { seen.push({ method: req.method, url: req.url, body }); res.end('{"jsonrpc":"2.0","id":1,"result":"0x1"}'); });
});

function request(method, urlPath, body) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: urlPath, headers: { "Content-Type": "application/json" } },
      (res) => { let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
    req.on("error", (e) => resolve({ status: 0, body: e.message }));
    req.end(body);
  });
}

let failures = 0;
const check = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"}  ${msg}`); if (!ok) failures++; };

(async () => {
  await new Promise((r) => fake.listen(FAKE_PORT, "127.0.0.1", r));
  const base = `http://127.0.0.1:${FAKE_PORT}`;
  const srv = spawn(process.execPath, [path.join(__dirname, "server.js")], {
    env: { ...process.env, PORT: String(PORT), RPC_URL: base, API_URL: base, ETH_URL: base }, stdio: "ignore" });
  for (let i = 0; i < 50; i++) { if ((await request("GET", "/")).status === 200) break; await new Promise((r) => setTimeout(r, 100)); }

  // Allowed reads reach the node.
  check((await request("GET", "/rpc/status")).status === 200, "GET /rpc/status is proxied");
  check((await request("GET", "/api/cosmos/bank/v1beta1/supply")).status === 200, "GET /api/cosmos/... is proxied");
  check((await request("POST", "/eth", '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}')).status === 200, "eth_blockNumber is proxied");

  // Host escape: must never contact anything but the configured node.
  const before = seen.length;
  for (const p of ["/rpc//127.0.0.1:9/x", "/api//127.0.0.1:9/x", "/rpc/%2F%2F127.0.0.1:9", "/api/..%2f..%2fadmin", "/api/cosmos/../../x", "/rpc/\\\\evil"]) {
    const r = await request("GET", p);
    check(r.status === 403, `host/path escape refused: ${p} -> ${r.status}`);
  }
  check(seen.length === before, "no escape attempt reached any upstream");

  // Writes and admin routes are refused.
  for (const p of ["/rpc/broadcast_tx_sync?tx=0x00", "/rpc/broadcast_tx_commit?tx=0x00", "/rpc/dial_seeds?seeds=x", "/rpc/unsafe_flush_mempool", "/rpc/net_info", "/rpc/dump_consensus_state", "/api/node/config"]) {
    check((await request("GET", p)).status === 403, `write/admin/address route refused: ${p}`);
  }
  check((await request("POST", "/api/cosmos/tx/v1beta1/txs", "{}")).status === 405, "POST to Cosmos REST refused");
  for (const m of ["eth_sendRawTransaction", "eth_sendTransaction", "personal_unlockAccount", "debug_traceTransaction", "miner_start"]) {
    check((await request("POST", "/eth", JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: [] }))).status === 403, `JSON-RPC ${m} refused`);
  }
  const batch = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "eth_blockNumber" }, { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: ["0x00"] }]);
  check((await request("POST", "/eth", batch)).status === 403, "batch hiding a write inside reads refused");
  const big = JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "eth_blockNumber" })));
  check((await request("POST", "/eth", big)).status === 403, "oversized JSON-RPC batch refused");
  check(!seen.some((r) => /broadcast|dial|unsafe|sendRaw|sendTransaction|personal_|debug_|miner_/.test(r.url + r.body)), "no write reached the node");

  // Chart history: only the three known ranges, GET only, and nothing else reaches the node.
  const n = seen.length;
  for (const p of ["/charts/", "/charts/year", "/charts/day?x=1", "/charts/../server.js", "/charts/all/x"]) check((await request("GET", p)).status === 404, `unknown chart range refused: ${p}`);
  check((await request("POST", "/charts/day", "{}")).status === 405, "POST to charts refused");
  check(seen.length === n, "refused chart requests never reach the node");
  check((await request("GET", "/charts/day")).status === 502, "bad node answer gives an error, not a crash");
  check((await request("GET", "/")).status === 200, "server still running after a failed chart request");

  // Static files.
  check((await request("GET", "/../server.js")).status !== 200 || !(await request("GET", "/../server.js")).body.includes("createServer"), "server source not served via ..");
  check((await request("GET", "/%2e%2e/server.js")).status === 403, "encoded traversal refused");
  const home = await request("GET", "/");
  check(/default-src 'self'/.test(home.headers["content-security-policy"] || "") && home.headers["x-frame-options"] === "DENY",
    "security headers set (CSP, X-Frame-Options)");

  // EIP-3091 links redirect to the #/ pages; anything else of that shape is not reflected.
  const txh = "0x" + "ab".repeat(32), addr = "0x" + "12".repeat(20);
  for (const [p, to] of [[`/tx/${txh}`, `/#/tx/${txh}`], [`/address/${addr}`, `/#/address/${addr}`], ["/block/123", "/#/block/123"], [`/token/${addr}`, `/#/address/${addr}`]]) {
    const r = await request("GET", p);
    check(r.status === 302 && r.headers.location === to, `EIP-3091 ${p} -> ${to}`);
  }
  for (const p of ["/tx/javascript:alert(1)", "/address/%22%3E%3Cscript%3E", "//evil.example/tx/1", "/block/1/../../x", `/tx/${txh}?x=//evil`]) {
    const r = await request("GET", p);
    check(r.status !== 302, `no redirect for ${p}`);
  }

  srv.kill(); fake.close();
  console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll explorer security checks passed.");
  process.exit(failures ? 1 : 0);
})();
