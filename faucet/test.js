// End-to-end faucet test against a running local network (make localnet && make start).
// Starts the faucet as a child process with a stub Turnstile server and checks sending,
// limits, input validation, persistence across restarts, and the start-up safety checks.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn } = require("node:child_process");
const lib = require("../tests/evm/lib.js");
const { ethers, luxeAddr, ethKey } = lib;
const provider = lib.provider();
const { parseAddress } = require("./server.js");

const PORT = 3092, STUB_PORT = 3093;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "luxe-faucet-"));
const keyFile = path.join(tmp, "key");
const stateFile = path.join(tmp, "state.json");
let passed = 0;
const ok = (cond, name) => {
  if (!cond) { console.error(`  FAIL  ${name}`); process.exitCode = 1; throw new Error(name); }
  console.log(`  PASS  ${name}`); passed++;
};

// Stub for Cloudflare's siteverify ("good" passes) and for a non-test chain's /status.
const stub = http.createServer((req, res) => {
  if (req.url === "/status") {
    res.end(JSON.stringify({ result: { node_info: { network: "luxechain-1" } } }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => res.end(JSON.stringify({ success: new URLSearchParams(body).get("response") === "good" })));
});

function startFaucet(extra = {}) {
  const env = {
    ...process.env, PORT: String(PORT), FAUCET_KEY_FILE: keyFile, STATE_FILE: stateFile,
    AMOUNT: "10", MAX_BALANCE: "100", PER_IP: "2",
    TURNSTILE_SITEKEY: "site", TURNSTILE_SECRET: "secret",
    TURNSTILE_VERIFY_URL: `http://127.0.0.1:${STUB_PORT}/verify`, ...extra,
  };
  const child = spawn(process.execPath, [path.join(__dirname, "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const ready = new Promise((resolve) => {
    const t = setInterval(() => { if (/faucet on http/.test(out)) { clearInterval(t); resolve(true); } }, 100);
    child.on("exit", () => { clearInterval(t); resolve(false); });
  });
  return { child, ready, output: () => out };
}
const stop = (f) => new Promise((r) => { if (f.child.exitCode !== null) return r(); f.child.on("exit", r); f.child.kill(); });
const claim = async (body) => {
  const r = await fetch(`${BASE}/claim`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const fresh = () => ethers.Wallet.createRandom().address;

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));
  fs.writeFileSync(keyFile, ethKey("treasury") + "\n", { mode: 0o644 });

  // Address parsing.
  const a = fresh();
  ok(parseAddress(luxeAddr(a)) === a, "luxe1 address decodes to the same 0x address");
  ok(parseAddress(a.toLowerCase()) === a, "lower-case 0x address accepted");
  const mixed = "0x8ba1f109551bD432803012645Ac136ddd64DBA72"; // valid EIP-55
  const flipped = mixed.replace("bD", "Bd");
  ok(parseAddress(mixed) === mixed && parseAddress(flipped) === null, "mixed-case 0x address with a wrong checksum refused");
  const l = luxeAddr(a);
  ok(parseAddress(l.slice(0, -1) + (l.endsWith("q") ? "p" : "q")) === null, "luxe1 address with a bad checksum refused");
  ok(parseAddress("cosmos1" + l.slice(5)) === null && parseAddress("hello") === null, "other prefixes and junk refused");

  // Start-up safety checks.
  let f = startFaucet();
  ok(!(await f.ready) && /readable by other users/.test(f.output()), "refuses a key file readable by other users");
  fs.chmodSync(keyFile, 0o600);
  f = startFaucet({ TURNSTILE_SECRET: "" });
  ok(!(await f.ready) && /both TURNSTILE_SITEKEY and TURNSTILE_SECRET/.test(f.output()), "refuses half a Turnstile configuration");
  f = startFaucet({ RPC_URL: `http://127.0.0.1:${STUB_PORT}` });
  ok(!(await f.ready) && /test networks only/.test(f.output()), "refuses to run on a chain ID that isn't a test network");

  f = startFaucet();
  ok(await f.ready, "starts on the local network");
  try {
    const cfg = await (await fetch(`${BASE}/config`)).json();
    ok(cfg.amount === "10.0" && cfg.turnstileSitekey === "site", "/config reports amount and Turnstile site key");
    const page = await fetch(`${BASE}/`);
    ok(/challenges\.cloudflare\.com/.test(page.headers.get("content-security-policy")) &&
      /frame-ancestors 'none'/.test(page.headers.get("content-security-policy")), "page served with a strict CSP allowing only Turnstile");

    ok((await claim({ address: fresh() })).status === 403, "claim without a bot-check token refused");
    ok((await claim({ address: fresh(), turnstile: "bad" })).status === 403, "claim with a failed bot check refused");

    const to1 = fresh();
    const r1 = await claim({ address: to1, turnstile: "good" });
    ok(r1.status === 200 && r1.body.tx, "claim sends test LUXE");
    await provider.waitForTransaction(r1.body.tx);
    ok((await provider.getBalance(to1)) === ethers.parseEther("10"), "recipient received exactly 10 LUXE");
    ok((await claim({ address: to1.toLowerCase(), turnstile: "good" })).status === 429, "second claim for the same address refused");

    const to2 = fresh();
    const r2 = await claim({ address: luxeAddr(to2), turnstile: "good" });
    ok(r2.status === 200 && r2.body.to === to2, "luxe1 address accepted and paid to the matching 0x address");
    await provider.waitForTransaction(r2.body.tx);
    ok((await claim({ address: fresh(), turnstile: "good" })).status === 429, "per-IP limit (2) enforced");

    ok((await claim({ address: "0x1234", turnstile: "good" })).status === 400, "invalid address refused");
    ok((await fetch(`${BASE}/claim`)).status === 405, "GET /claim refused");
    const big = await fetch(`${BASE}/claim`, { method: "POST", body: "x".repeat(10_000) }).catch(() => ({ status: 413 }));
    ok(big.status === 413, "oversized request refused");
    const logo = await fetch(`${BASE}/logo.svg`);
    ok(logo.status === 200 && logo.headers.get("content-type") === "image/svg+xml" && !/M110 92/.test(await logo.text()),
      "logo served as SVG (the letter-free version)");
    ok((await fetch(`${BASE}/%2e%2e/server.js`)).status === 404 && (await fetch(`${BASE}/server.js`)).status === 404,
      "server files not served");
  } finally {
    await stop(f);
  }

  // Limits survive a restart; parallel claims for one address pay once; rich addresses refused.
  f = startFaucet({ PER_IP: "50" });
  ok(await f.ready, "restarts with saved state");
  try {
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const paid = Object.keys(saved).find((k) => k.startsWith("addr:"));
    ok((await claim({ address: paid.slice(5), turnstile: "good" })).status === 429, "address limit survives a restart");
    const to3 = fresh();
    const results = await Promise.all([1, 2, 3, 4].map(() => claim({ address: to3, turnstile: "good" })));
    ok(results.filter((r) => r.status === 200).length === 1, "4 parallel claims for one address pay exactly once");
    const treasury = new ethers.Wallet(ethKey("treasury")).address;
    const v = new ethers.Wallet(ethKey("validator")).address;
    ok((await claim({ address: v === treasury ? fresh() : v, turnstile: "good" })).status === 400,
      "address already holding 100+ LUXE refused");
    const health = await (await fetch(`${BASE}/health`)).json();
    ok(Number(health.balance) > 0, "/health reports the faucet balance");
  } finally {
    await stop(f);
  }
  console.log(`Faucet test: ${passed} checks passed.`);
}

main()
  .catch((e) => { if (!process.exitCode) { console.error(e); process.exitCode = 1; } })
  .finally(() => { stub.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
