// LuxeChain Explorer server: serves the web app and proxies read-only requests to a node,
// so the browser needs no CORS changes on the node. No dependencies.
//
//   node explorer/server.js            -> http://127.0.0.1:3001
//   env: PORT, RPC_URL (CometBFT, :26657), API_URL (Cosmos REST, :1317), ETH_URL (JSON-RPC, :8545)

const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 3001);
const HOST = process.env.HOST || "127.0.0.1";
const UPSTREAMS = {
  "/rpc": process.env.RPC_URL || "http://127.0.0.1:26657",
  "/api": process.env.API_URL || "http://127.0.0.1:1317",
  "/eth": process.env.ETH_URL || "http://127.0.0.1:8545",
};
// The explorer only reads. Anything that could change state is refused.
// CometBFT RPC also answers GET for writes (broadcast_tx_*) and admin calls, so allowlist routes.
// /net_info is left out on purpose: it lists the IP addresses of the node and its peers.
const RPC_READ_ROUTES = new Set(["/status", "/block", "/blockchain", "/block_results", "/validators", "/tx", "/tx_search", "/abci_info"]);
// Cosmos REST: query routes only (broadcast is POST, which is refused anyway).
const API_READ_PREFIXES = ["/cosmos/", "/ibc/", "/cosmos.evm/"];
const ETH_READ_METHODS = new Set([
  "eth_chainId", "eth_blockNumber", "eth_getBalance", "eth_getCode", "eth_getTransactionCount",
  "eth_getTransactionByHash", "eth_getTransactionReceipt", "eth_getBlockByNumber", "eth_getBlockByHash",
  "eth_call", "eth_gasPrice", "eth_feeHistory", "net_version", "web3_clientVersion",
]);
const PUBLIC = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
};

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, ...SECURITY_HEADERS });
  res.end(body);
}

// Builds the upstream URL from the configured node's origin plus a validated path, so a
// request like "/rpc//other-host/x" can never redirect the proxy to another host.
function upstreamURL(base, prefix, rawPath) {
  const rest = rawPath.slice(prefix.length) || "/";
  const [pathname, query = ""] = rest.split(/\?(.*)/s, 2);
  if (!pathname.startsWith("/") || pathname.startsWith("//") || pathname.includes("\\")) return null;
  if (decodeURIComponent(pathname).split("/").includes("..")) return null;
  if (prefix === "/rpc" && !RPC_READ_ROUTES.has(pathname)) return null;
  if (prefix === "/api" && !API_READ_PREFIXES.some((p) => pathname.startsWith(p))) return null;
  const u = new URL(base);
  u.pathname = pathname; u.search = query ? "?" + query : "";
  return u.origin === new URL(base).origin ? u : null;
}

function proxy(req, res, base, prefix) {
  let target;
  try { target = upstreamURL(base, prefix, req.url); } catch { target = null; }
  if (!target) return send(res, 403, "route not allowed (read-only explorer)");
  const chunks = [];
  let size = 0;
  req.on("data", (c) => { size += c.length; if (size > 1e6) return req.destroy(); chunks.push(c); });
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (prefix === "/eth") {
      if (req.method !== "POST") return send(res, 405, "POST only");
      try {
        const calls = [].concat(JSON.parse(body.toString() || "null"));
        if (calls.length > 20 || !calls.every((c) => c && ETH_READ_METHODS.has(c.method))) return send(res, 403, "read-only explorer");
      } catch { return send(res, 400, "bad JSON-RPC request"); }
    } else if (req.method !== "GET") {
      return send(res, 405, "GET only");
    }
    const up = http.request(target, {
      method: req.method,
      headers: { "Content-Type": "application/json", "Content-Length": body.length },
      timeout: 15000,
    }, (r) => {
      res.writeHead(r.statusCode || 502, { "Content-Type": r.headers["content-type"] || "application/json", "X-Content-Type-Options": "nosniff" });
      r.pipe(res);
    });
    up.on("timeout", () => up.destroy(new Error("upstream timeout")));
    up.on("error", (e) => { if (!res.headersSent) send(res, 502, `node unreachable: ${e.message}`); });
    up.end(body);
  });
}

// ---- History for the charts: GET /charts/day, /week, /all and /bridge ----
// Read from the node's block headers and transaction index. Finished periods never change, so they
// are kept in memory, and each answer is reused for a minute: visitors add no load to the node.
const HOUR = 3600e3, DAY = 24 * HOUR;
const CHART_RANGES = new Set(["day", "week", "all", "bridge"]);
const LINE_POINTS = 48, MAX_COLUMNS = 60, ANSWER_MS = 60e3;
const timeOf = new Map(); // height -> time (ms)
const firstAt = new Map(); // time (ms) -> first height at or after it
const txsIn = new Map(); // "from-to" heights -> number of transactions
const answers = new Map(); // range -> { at, promise }
const remember = (map, key, value) => { if (map.size > 5000) map.delete(map.keys().next().value); map.set(key, value); return value; };

function nodeRPC(route) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(route, UPSTREAMS["/rpc"]), { timeout: 15000 }, (r) => {
      let d = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (d += c));
      r.on("end", () => {
        try { const j = JSON.parse(d); if (j.error) throw new Error(j.error.data || j.error.message); resolve(j.result); } catch (e) { reject(e); }
      });
      r.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("node timeout")));
    req.on("error", reject);
  });
}
async function blockTime(h) {
  if (timeOf.has(h)) return timeOf.get(h);
  const r = await nodeRPC(`/blockchain?minHeight=${h}&maxHeight=${h}`);
  return remember(timeOf, h, Date.parse(r.block_metas[0].header.time));
}
// First height made at or after time t; last + 1 if there is none yet. Blocks come at a steady pace,
// so it guesses from the times at both ends and closes in, halving the range every third step so a
// long pause in the chain can't slow it down.
async function heightAt(t, first, last) {
  if (firstAt.has(t)) return firstAt.get(t);
  if ((await blockTime(last)) < t) return last + 1;
  let lo = first, hi = last;
  if ((await blockTime(lo)) >= t) return remember(firstAt, t, lo);
  // From here block lo is before t and block hi is not.
  for (let step = 0; hi - lo > 1; step++) {
    const a = await blockTime(lo), b = await blockTime(hi);
    const guess = step % 3 === 2 ? (lo + hi) >> 1 : lo + Math.floor(((t - a) / (b - a)) * (hi - lo)) + (step % 3);
    const mid = Math.max(lo + 1, Math.min(hi - 1, guess));
    if ((await blockTime(mid)) < t) lo = mid; else hi = mid;
  }
  lo = hi;
  return remember(firstAt, t, lo);
}
async function countTxs(from, to, finished) { // heights from <= h < to
  if (to <= from) return 0;
  const key = `${from}-${to}`;
  if (txsIn.has(key)) return txsIn.get(key);
  const q = encodeURIComponent(`"tx.height>=${from} AND tx.height<${to}"`);
  const n = Number((await nodeRPC(`/tx_search?query=${q}&per_page=1`)).total_count);
  return finished ? remember(txsIn, key, n) : n;
}
// Runs fn over the items, four at a time, keeping their order.
async function mapFew(items, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]); } }));
  return out;
}
async function buildCharts(range) {
  const sync = (await nodeRPC("/status")).sync_info;
  const last = Number(sync.latest_block_height), now = Date.parse(sync.latest_block_time);
  // Block 1 carries the genesis time, not the time it was made, so history starts at block 2.
  const first = Math.max(2, Number(sync.earliest_block_height));
  if (last <= first) return { range, unit: "day", columns: [], blockTime: [] };
  const launched = await blockTime(first);

  let unit = DAY, start;
  if (range === "day") { unit = HOUR; start = Math.floor(now / HOUR) * HOUR - 23 * HOUR; }
  else {
    const today = Math.floor(now / DAY) * DAY, firstDay = Math.floor(launched / DAY) * DAY;
    start = range === "week" ? today - 6 * DAY : firstDay;
    unit = DAY * Math.max(1, Math.ceil(((today - start) / DAY + 1) / MAX_COLUMNS));
  }
  while (start + unit <= launched) start += unit;

  const starts = [];
  for (let t = start; t <= now; t += unit) starts.push(t);
  const heights = [...await mapFew(starts, (t) => heightAt(t, first, last)), last + 1];
  const columns = await mapFew(starts.map((_, i) => i), async (i) => {
    const t = starts[i], end = t + unit, finished = end <= now, from = heights[i], to = heights[i + 1];
    return { t, end, blocks: to - from, txs: await countTxs(from, to, finished), partial: !finished || t < launched };
  });
  // Average block time over equal runs of blocks. Runs start at fixed heights so they can be reused.
  const begin = await heightAt(Math.max(start, launched), first, last);
  const step = Math.max(1, Math.ceil((last - begin) / LINE_POINTS));
  const marks = [begin];
  for (let h = (Math.floor(begin / step) + 1) * step; h <= last; h += step) if (h - marks[marks.length - 1] >= step / 2) marks.push(h);
  await mapFew(marks, blockTime);
  const blockTimes = [];
  for (let i = 1; i < marks.length; i++) {
    const a = await blockTime(marks[i - 1]), b = await blockTime(marks[i]);
    blockTimes.push({ t: b, from: marks[i - 1], to: marks[i], seconds: (b - a) / 1000 / (marks[i] - marks[i - 1]) });
  }
  const before = range === "all" ? 0 : await countTxs(first, await heightAt(start, first, last), true);
  return { range, unit: unit === HOUR ? "hour" : "day", unitDays: unit / DAY, launched, txsBefore: before, columns, blockTime: blockTimes };
}
// Transfers over the Base <-> LuxeChain bridge, from the bridge contract's own events. Each finished
// block is read once; the next request carries on from there.
const BRIDGE = { chain: "luxechain-1", router: "0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf", base: 8453,
  sent: "0xd229aacb94204188fe8042965fa6b269c62dc5818b21238779ab64bdd17efeec", // SentTransferRemote(uint32,bytes32,uint256)
  received: "0xba20947a325f450d232530e5f5fce293e7963499d5309a07cee84a269f2f15a6" }; // ReceivedTransferRemote(uint32,bytes32,uint256)
const bridgeSeen = { to: 1, transfers: [] };
function ethRPC(method, params) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const req = http.request(new URL(UPSTREAMS["/eth"]), { method: "POST", timeout: 15000,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (r) => {
      let d = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (d += c));
      r.on("end", () => { try { const j = JSON.parse(d); if (j.error) throw new Error(j.error.message); resolve(j.result); } catch (e) { reject(e); } });
      r.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("node timeout")));
    req.on("error", reject);
    req.end(body);
  });
}
async function buildBridge() {
  if ((await nodeRPC("/status")).node_info.network !== BRIDGE.chain) return { live: false };
  const last = parseInt(await ethRPC("eth_blockNumber", []), 16), hex = (n) => "0x" + n.toString(16);
  // Almost every block is empty and scanning them all for events is slow, so ask the transaction
  // index which blocks had transactions and read the events of just those.
  const busy = new Set(), q = encodeURIComponent(`"tx.height>${bridgeSeen.to} AND tx.height<=${last}"`);
  for (let page = 1, read = 0; ; page++) {
    const r = await nodeRPC(`/tx_search?query=${q}&per_page=100&page=${page}&order_by=%22asc%22`);
    r.txs.forEach((x) => busy.add(Number(x.height)));
    read += r.txs.length;
    if (!r.txs.length || read >= Number(r.total_count)) break;
  }
  const found = (await mapFew([...busy], (h) => ethRPC("eth_getLogs", [{ address: BRIDGE.router, fromBlock: hex(h), toBlock: hex(h), topics: [[BRIDGE.sent, BRIDGE.received]] }]))).flat();
  const fresh = (await mapFew(found, async (l) => ({ height: parseInt(l.blockNumber, 16), t: await blockTime(parseInt(l.blockNumber, 16)), tx: l.transactionHash,
    toBase: l.topics[0] === BRIDGE.sent, chain: parseInt(l.topics[1], 16), who: "0x" + l.topics[2].slice(-40), amount: BigInt(l.data).toString() }))).filter((x) => x.chain === BRIDGE.base);
  if (last > bridgeSeen.to) { bridgeSeen.transfers.push(...fresh.filter((x) => x.height > bridgeSeen.to)); bridgeSeen.to = last; }

  const all = bridgeSeen.transfers, days = await charts("all");
  const sum = (list) => list.reduce((a, x) => a + BigInt(x.amount), 0n).toString();
  const columns = days.columns.map((c) => {
    const here = all.filter((x) => x.t >= c.t && x.t < c.end), out = here.filter((x) => x.toBase), back = here.filter((x) => !x.toBase);
    return { t: c.t, end: c.end, partial: c.end > Date.now(), toBase: out.length, toLuxe: back.length, toBaseAmount: sum(out), toLuxeAmount: sum(back) };
  });
  return { live: true, unitDays: days.unitDays, count: all.length, moved: sum(all), columns, latest: all.slice(-20).reverse() };
}
function charts(range) {
  const old = answers.get(range);
  if (old && Date.now() - old.at < ANSWER_MS) return old.promise;
  const entry = { at: Date.now(), promise: range === "bridge" ? buildBridge() : buildCharts(range) };
  answers.set(range, entry);
  entry.promise.catch(() => { if (answers.get(range) === entry) answers.delete(range); });
  return entry.promise;
}

http.createServer((req, res) => {
  const url = req.url || "/";
  if (url.startsWith("/charts/")) {
    const range = url.slice("/charts/".length);
    if (req.method !== "GET") return send(res, 405, "GET only");
    if (!CHART_RANGES.has(range)) return send(res, 404, "not found");
    return charts(range).then((d) => send(res, 200, JSON.stringify(d), "application/json"),
      () => send(res, 502, "history unavailable"));
  }
  for (const prefix of Object.keys(UPSTREAMS)) {
    if (url === prefix || url.startsWith(prefix + "/") || url.startsWith(prefix + "?")) {
      return proxy(req, res, UPSTREAMS[prefix], prefix);
    }
  }
  if (req.method !== "GET") return send(res, 405, "GET only");
  // EIP-3091 links (what wallets open: /tx/<hash>, /address/<addr>, /block/<n>, /token/<addr>)
  // redirect to the explorer's own #/ pages. Only these exact shapes, so nothing else is reflected.
  const eip3091 = url.match(/^\/(tx|address|block|token)\/(0x[0-9a-fA-F]{40}|0x[0-9a-fA-F]{64}|[0-9A-Fa-f]{64}|[0-9]{1,20})\/?$/);
  if (eip3091) {
    const page = eip3091[1] === "token" ? "address" : eip3091[1];
    res.writeHead(302, { Location: `/#/${page}/${eip3091[2]}`, "Cache-Control": "no-store" });
    return res.end();
  }
  const rel = decodeURIComponent(url.split("?")[0]);
  const file = path.normalize(path.join(PUBLIC, rel === "/" ? "index.html" : rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, "forbidden");
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, "not found");
    send(res, 200, data, MIME[path.extname(file)] || "application/octet-stream");
  });
}).listen(PORT, HOST, () => {
  console.log(`LuxeChain Explorer on http://${HOST}:${PORT}`);
  for (const [k, v] of Object.entries(UPSTREAMS)) console.log(`  ${k.padEnd(5)} -> ${v}`);
});
