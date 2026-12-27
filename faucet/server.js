// LuxeChain testnet faucet: sends a fixed amount of test LUXE to an address, with limits per
// address and per IP, an optional Cloudflare Turnstile check, and a refusal to run on any chain
// whose ID doesn't mark it as a test network. See README.md.
"use strict";
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { ethers } = require("ethers");

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const CFG = {
  host: env("HOST", "127.0.0.1"),
  port: Number(env("PORT", "3002")),
  ethUrl: env("ETH_URL", "http://127.0.0.1:8545"),
  rpcUrl: env("RPC_URL", "http://127.0.0.1:26657"),
  keyFile: env("FAUCET_KEY_FILE", ""),
  amount: ethers.parseEther(env("AMOUNT", "10")),
  maxBalance: ethers.parseEther(env("MAX_BALANCE", "100")),
  windowMs: Number(env("WINDOW_HOURS", "24")) * 3600_000,
  perIp: Number(env("PER_IP", "3")),
  trustProxy: env("TRUST_PROXY", "0") === "1",
  turnstileSite: env("TURNSTILE_SITEKEY", ""),
  turnstileSecret: env("TURNSTILE_SECRET", ""),
  turnstileUrl: env("TURNSTILE_VERIFY_URL", "https://challenges.cloudflare.com/turnstile/v0/siteverify"),
  stateFile: env("STATE_FILE", ""),
};
const TEST_CHAIN = /(testnet|devnet|local|ceremony)/;
const PUBLIC = path.join(__dirname, "public");

// ---------------------------------------------------------------- addresses
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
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
/** Decodes a luxe1... address to 0x hex, or returns null. Checksum is verified. */
function luxeToHex(addr) {
  const s = addr.toLowerCase();
  if (s !== addr && addr.toUpperCase() !== addr) return null;
  const pos = s.lastIndexOf("1");
  if (s.slice(0, pos) !== "luxe" || s.length - pos !== 39) return null;
  const data = [...s.slice(pos + 1)].map((c) => BECH32.indexOf(c));
  if (data.includes(-1)) return null;
  const hrp = [...[..."luxe"].map((c) => c.charCodeAt(0) >> 5), 0, ...[..."luxe"].map((c) => c.charCodeAt(0) & 31)];
  if (polymod([...hrp, ...data]) !== 1) return null;
  let acc = 0, bits = 0;
  const out = [];
  for (const v of data.slice(0, -6)) {
    acc = (acc << 5) | v; bits += 5;
    while (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); }
  }
  if (out.length !== 20) return null;
  return ethers.getAddress("0x" + Buffer.from(out).toString("hex"));
}
function parseAddress(input) {
  if (typeof input !== "string") return null;
  const a = input.trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) {
    try { return ethers.getAddress(a); } catch { return null; } // mixed case must be a valid EIP-55 checksum
  }
  return a.toLowerCase().startsWith("luxe1") ? luxeToHex(a) : null;
}

// ---------------------------------------------------------------- limits
/** Claim times per key (address or IP), pruned to the window. Optionally saved to STATE_FILE. */
const claims = new Map();
function recent(key, now) {
  const list = (claims.get(key) || []).filter((t) => now - t < CFG.windowMs);
  if (list.length) claims.set(key, list); else claims.delete(key);
  return list;
}
function saveState() {
  if (!CFG.stateFile) return;
  const tmp = CFG.stateFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(claims)), { mode: 0o600 });
  fs.renameSync(tmp, CFG.stateFile);
}
function loadState() {
  if (!CFG.stateFile || !fs.existsSync(CFG.stateFile)) return;
  for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(CFG.stateFile, "utf8")))) {
    if (Array.isArray(v)) claims.set(k, v.filter((t) => Number.isFinite(t)));
  }
}
function clientIp(req) {
  if (CFG.trustProxy) {
    const cf = req.headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf) return cf.trim();
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff) return xff.split(",")[0].trim();
  }
  return req.socket.remoteAddress || "unknown";
}

// ---------------------------------------------------------------- sending
let wallet, provider;
let queue = Promise.resolve();
/** Sends one at a time, so nonces never collide. */
function send(to) {
  const job = queue.then(async () => {
    const tx = await wallet.sendTransaction({ to, value: CFG.amount });
    return tx.hash;
  });
  queue = job.catch(() => {});
  return job;
}

async function verifyTurnstile(token, ip) {
  if (!CFG.turnstileSecret) return true;
  if (typeof token !== "string" || !token || token.length > 2048) return false;
  const body = new URLSearchParams({ secret: CFG.turnstileSecret, response: token, remoteip: ip });
  try {
    const r = await fetch(CFG.turnstileUrl, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    const j = await r.json();
    return j.success === true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- http
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};
function csp() {
  const ts = CFG.turnstileSite ? " https://challenges.cloudflare.com" : "";
  return `default-src 'none'; script-src 'self'${ts}; frame-src${ts || " 'none'"}; style-src 'self'; ` +
    `connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
function json(res, status, obj) {
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
function serveStatic(req, res) {
  const name = req.url === "/" ? "index.html" : req.url.slice(1);
  if (!/^[a-z0-9-]+\.(html|js|css|svg)$/.test(name)) return json(res, 404, { error: "not found" });
  const file = path.join(PUBLIC, name);
  if (!fs.existsSync(file)) return json(res, 404, { error: "not found" });
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": TYPES[path.extname(name)], "Content-Security-Policy": csp() });
  res.end(fs.readFileSync(file));
}
function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function claim(req, res) {
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    return json(res, e.status || 400, { error: e.status ? "request too large" : "send JSON: {\"address\": \"...\"}" });
  }
  const to = parseAddress(body && body.address);
  if (!to) return json(res, 400, { error: "not a valid 0x... or luxe1... address" });
  const ip = clientIp(req);
  if (!(await verifyTurnstile(body.turnstile, ip))) return json(res, 403, { error: "bot check failed, reload and try again" });

  const now = Date.now();
  const aKey = "addr:" + to.toLowerCase(), iKey = "ip:" + ip;
  if (recent(aKey, now).length) return json(res, 429, { error: "this address already received test LUXE recently" });
  if (recent(iKey, now).length >= CFG.perIp) return json(res, 429, { error: "too many requests from your network, try later" });
  // Reserve before awaiting anything, so parallel requests can't both pass the checks.
  claims.set(aKey, [...recent(aKey, now), now]);
  claims.set(iKey, [...recent(iKey, now), now]);
  const release = () => {
    for (const k of [aKey, iKey]) {
      const l = (claims.get(k) || []).filter((t) => t !== now);
      if (l.length) claims.set(k, l); else claims.delete(k);
    }
  };

  try {
    if ((await provider.getBalance(to)) >= CFG.maxBalance) {
      release();
      return json(res, 400, { error: "this address already has enough test LUXE" });
    }
    if ((await provider.getBalance(wallet.address)) < CFG.amount * 2n) {
      release();
      return json(res, 503, { error: "the faucet is empty, please tell the LuxeChain team" });
    }
    const hash = await send(to);
    saveState();
    console.log(`sent ${ethers.formatEther(CFG.amount)} LUXE to ${to} (${hash})`);
    return json(res, 200, { ok: true, to, amount: ethers.formatEther(CFG.amount), tx: hash });
  } catch (e) {
    release();
    console.error(`send to ${to} failed: ${e.shortMessage || e.message}`);
    return json(res, 502, { error: "could not send, try again in a minute" });
  }
}

async function handle(req, res) {
  const url = (req.url || "/").split("?")[0];
  req.url = url;
  if (url === "/claim") {
    if (req.method !== "POST") return json(res, 405, { error: "use POST" });
    return claim(req, res);
  }
  if (req.method !== "GET") return json(res, 405, { error: "use GET" });
  if (url === "/config") {
    return json(res, 200, {
      amount: ethers.formatEther(CFG.amount),
      windowHours: CFG.windowMs / 3600_000,
      turnstileSitekey: CFG.turnstileSite || null,
      faucetAddress: wallet.address,
    });
  }
  if (url === "/health") {
    const bal = await provider.getBalance(wallet.address);
    return json(res, bal >= CFG.amount * 2n ? 200 : 503, { balance: ethers.formatEther(bal), claimsLeft: (bal / CFG.amount).toString() });
  }
  return serveStatic(req, res);
}

// ---------------------------------------------------------------- start
function loadKey() {
  if (!CFG.keyFile) throw new Error("set FAUCET_KEY_FILE to a file holding the faucet's private key (hex)");
  const st = fs.statSync(CFG.keyFile);
  if (process.platform !== "win32" && (st.mode & 0o077) !== 0) {
    throw new Error(`${CFG.keyFile} is readable by other users; run: chmod 600 ${CFG.keyFile}`);
  }
  const k = fs.readFileSync(CFG.keyFile, "utf8").trim();
  return k.startsWith("0x") ? k : "0x" + k;
}

async function main() {
  if ((CFG.turnstileSite === "") !== (CFG.turnstileSecret === "")) {
    throw new Error("set both TURNSTILE_SITEKEY and TURNSTILE_SECRET, or neither");
  }
  // The node may still be starting (for example after a reboot): wait for it instead of exiting.
  let status;
  for (let i = 1; ; i++) {
    try {
      status = await (await fetch(CFG.rpcUrl + "/status", { signal: AbortSignal.timeout(10_000) })).json();
      break;
    } catch (e) {
      if (i >= Number(env("NODE_WAIT_SECONDS", "120")) / 2) throw new Error(`node RPC ${CFG.rpcUrl} not reachable: ${e.message}`);
      if (i === 1) console.log(`Waiting for the node at ${CFG.rpcUrl}...`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const chainId = status.result.node_info.network;
  if (!TEST_CHAIN.test(chainId)) throw new Error(`refusing to run on ${chainId}: the faucet is for test networks only`);
  provider = new ethers.JsonRpcProvider(CFG.ethUrl, undefined, { staticNetwork: true });
  wallet = new ethers.NonceManager(new ethers.Wallet(loadKey(), provider));
  wallet.address = await wallet.getAddress();
  loadState();
  if (!CFG.turnstileSecret) console.warn("Warning: no Turnstile bot check configured; fine for private testing only.");
  http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    });
  }).listen(CFG.port, CFG.host, () => {
    console.log(`LuxeChain faucet on http://${CFG.host}:${CFG.port} (chain ${chainId}, ${ethers.formatEther(CFG.amount)} LUXE per claim, from ${wallet.address})`);
  });
}

if (require.main === module) {
  main().catch((e) => { console.error("Faucet failed to start: " + e.message); process.exit(1); });
}
module.exports = { parseAddress, luxeToHex };
