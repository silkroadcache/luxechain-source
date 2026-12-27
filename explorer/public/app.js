// LuxeChain Explorer: a single-page app over the node's CometBFT RPC (/rpc), Cosmos REST (/api)
// and Ethereum JSON-RPC (/eth), all proxied read-only by server.js.
"use strict";

const NATIVE = "aluxe";
const NATIVE_ERC20 = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const $view = document.getElementById("view");
let refreshTimer = null;
let validatorsByCons = null; // consensus address (hex) -> validator
let NET = null; // { id, mainnet, evmId }

// Named addresses on mainnet (luxechain-1), so people see what an address is at a glance.
const KNOWN_MAINNET = {
  "0x173bd5b45a1c42ca4b94941dd382c22ade5f2dca": ["Team treasury (Safe)", "The LuxeCoin team's Safe: the same address and owner on Base, BNB Smart Chain and LuxeChain."],
  "0x0027e24c83b64900cca91ce1e2c096eef2fed65c": ["Guardian Safe", "Can cancel any change waiting in the bridge timelock."],
  "0xe48e34130266c7ab31eac97bb4ee2924abaa00c3": ["Bridge timelock", "Owns the bridge contracts. Every change waits 3 days in public before it can run."],
  "0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf": ["Bridge to Base", "Releases LUXE on LuxeChain when the same amount is locked on Base, and takes it back when it returns."],
  "0x278b49652e708bf4d13126c90b5a481fa6b429d9": ["Hyperlane mailbox", "Sends and receives bridge messages between LuxeChain and Base."],
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": ["Native LUXE ERC-20", "LUXE itself, usable from smart contracts as an ERC-20."],
};
const known = (hex) => (NET?.mainnet || hex === NATIVE_ERC20 ? KNOWN_MAINNET[(hex || "").toLowerCase()] : null);
const copyBtn = (text) => `<button class="copy" type="button" data-copy="${esc(text)}" aria-label="Copy">Copy</button>`;
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-copy]");
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; b.classList.add("done"); }
  catch { b.textContent = "Select it"; }
  setTimeout(() => { b.textContent = "Copy"; b.classList.remove("done"); }, 1500);
});
async function loadNet() {
  if (NET) return NET;
  const [st, evm] = await Promise.all([rpc("/status"), eth("eth_chainId").catch(() => "0x0")]);
  const id = st.node_info.network;
  NET = { id, mainnet: !/test|dev|local/i.test(id), evmId: hexToNum(evm) };
  NET.rpc = NET.mainnet ? "https://rpc.luxecoin.co" : "https://testnet-rpc.luxecoin.co";
  NET.other = NET.mainnet ? ["Testnet explorer", "https://testnet-explorer.luxecoin.co"] : ["Mainnet explorer", "https://explorer.luxecoin.co"];
  const pill = document.getElementById("netpill");
  pill.textContent = NET.mainnet ? "Mainnet" : "Testnet";
  pill.className = "pill " + (NET.mainnet ? "main" : "test");
  document.getElementById("footlinks").innerHTML = `<a href="https://luxecoin.co" rel="noopener">luxecoin.co</a>${NET.other ? ` · <a href="${NET.other[1]}" rel="noopener">${NET.other[0]}</a>` : ""} · RPC <span class="mono">${esc(NET.rpc)}</span>`;
  return NET;
}
const title = (t) => { document.title = (t ? t + " · " : "") + "LuxeChain Explorer" + (NET && !NET.mainnet ? " (testnet)" : ""); };

// ---------------------------------------------------------------- helpers

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) { const e = new Error(`${r.status} ${await r.text()}`); e.status = r.status; throw e; }
  return r.json();
}
const rpc = (path) => getJSON("/rpc" + path).then((j) => { if (j.error) throw new Error(j.error.data || j.error.message); return j.result; });
const api = (path) => getJSON("/api" + path);
let ethId = 0;
async function eth(method, params = []) {
  const r = await fetch("/eth", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++ethId, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

function fmtUnits(raw, decimals = 18, maxFrac = 4) {
  let v; try { v = BigInt(raw); } catch { return esc(raw); }
  const neg = v < 0n; if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base, rem = v % base;
  const frac = maxFrac > 0 ? rem.toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "") : "";
  if (whole === 0n && rem > 0n && !frac) return (neg ? "-" : "") + "<0." + "0".repeat(Math.max(0, maxFrac - 1)) + "1";
  return (neg ? "-" : "") + whole.toLocaleString("en-US") + (frac ? "." + frac : "");
}
const luxe = (aluxe) => `${fmtUnits(aluxe)} LUXE`;
function coin(c) {
  if (c.denom === NATIVE) return luxe(c.amount);
  const short = c.denom.startsWith("ibc/") ? `ibc/${c.denom.slice(4, 10)}…` : c.denom;
  return `${esc(fmtUnits(c.amount))} <span class="muted">${esc(short)}</span>`;
}
function ago(ts) {
  const s = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return `${s}s ago`; if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`; return `${Math.floor(s / 86400)}d ago`;
}
const short = (h, n = 8) => (h && h.length > 2 * n + 3 ? `${h.slice(0, n + (h.startsWith("0x") ? 2 : 0))}…${h.slice(-n)}` : h || "");
const hexToNum = (h) => (h ? Number(BigInt(h)) : 0);
const msgType = (t) => (t || "").split(".").pop().replace(/^Msg/, "");
async function sha256Hex(bytes) {
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(d), (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}

// ---------------------------------------------------------------- keccak-256 / EIP-55 checksums

// Keccak-256 (the Ethereum variant), BigInt lanes. Small inputs only (addresses).
const KECCAK_RC = ["0x1","0x8082","0x800000000000808a","0x8000000080008000","0x808b","0x80000001","0x8000000080008081","0x8000000000008009","0x8a","0x88","0x80008009","0x8000000a","0x8000808b","0x800000000000008b","0x8000000000008089","0x8000000000008003","0x8000000000008002","0x8000000000000080","0x800a","0x800000008000000a","0x8000000080008081","0x8000000000008080","0x80000001","0x8000000080008008"].map(BigInt);
const KECCAK_ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const M64 = (1n << 64n) - 1n;
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64);
function keccak256(bytes) {
  const rate = 136, msg = [...bytes, 0x01];
  while (msg.length % rate) msg.push(0);
  msg[msg.length - 1] |= 0x80;
  const A = new Array(25).fill(0n);
  for (let off = 0; off < msg.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let b = 7; b >= 0; b--) lane = (lane << 8n) | BigInt(msg[off + i * 8 + b]);
      A[i] ^= lane;
    }
    for (let round = 0; round < 24; round++) {
      const C = [0, 1, 2, 3, 4].map((x) => A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20]);
      for (let x = 0; x < 5; x++) {
        const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
        for (let y = 0; y < 25; y += 5) A[x + y] ^= D;
      }
      const B = new Array(25);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], KECCAK_ROT[x + 5 * y]);
      for (let x = 0; x < 5; x++) for (let y = 0; y < 25; y += 5) A[x + y] = B[x + y] ^ (~B[((x + 1) % 5) + y] & M64 & B[((x + 2) % 5) + y]);
      A[0] ^= KECCAK_RC[round];
    }
  }
  let out = "";
  for (let i = 0; i < 4; i++) for (let b = 0; b < 8; b++) out += ((A[i] >> BigInt(8 * b)) & 0xffn).toString(16).padStart(2, "0");
  return out;
}
function toChecksumAddress(addr) {
  const lower = addr.toLowerCase().replace(/^0x/, "");
  const h = keccak256([...lower].map((c) => c.charCodeAt(0)));
  return "0x" + [...lower].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join("");
}

// ---------------------------------------------------------------- bech32 (BIP-173)

const B32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values) {
  const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let chk = 1;
  for (const v of values) { const b = chk >> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= G[i]; }
  return chk;
}
const hrpExpand = (h) => [...[...h].map((c) => c.charCodeAt(0) >> 5), 0, ...[...h].map((c) => c.charCodeAt(0) & 31)];
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = [], maxv = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & maxv); } }
  if (pad && bits > 0) out.push((acc << (to - bits)) & maxv);
  else if (!pad && (bits >= from || ((acc << (to - bits)) & maxv))) return null;
  return out;
}
function bech32Encode(hrp, bytes) {
  const data = convertBits(bytes, 8, 5, true);
  const pm = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = [0, 1, 2, 3, 4, 5].map((i) => (pm >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...chk].map((d) => B32[d]).join("");
}
function bech32Decode(s) {
  s = s.toLowerCase(); const p = s.lastIndexOf("1"); if (p < 1) return null;
  const hrp = s.slice(0, p), data = [...s.slice(p + 1)].map((c) => B32.indexOf(c));
  if (data.includes(-1) || data.length < 6 || polymod([...hrpExpand(hrp), ...data]) !== 1) return null;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  return bytes ? { hrp, bytes } : null;
}
const hexToBytes = (h) => h.replace(/^0x/, "").match(/../g).map((b) => parseInt(b, 16));
const bytesToHex = (b) => "0x" + b.map((x) => x.toString(16).padStart(2, "0")).join("");
function addrForms(a) {
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) return { hex: a.toLowerCase(), bech: bech32Encode("luxe", hexToBytes(a)) };
  const d = bech32Decode(a);
  if (d && d.bytes.length === 20 && d.hrp === "luxe") return { hex: bytesToHex(d.bytes), bech: a.toLowerCase() };
  if (d && d.bytes.length === 20 && d.hrp === "luxevaloper") return { hex: bytesToHex(d.bytes), bech: bech32Encode("luxe", d.bytes), valoper: a.toLowerCase() };
  return null;
}
const addrLink = (a, label) => {
  if (!a) return '<span class="muted">—</span>';
  const f = addrForms(a), k = f && known(f.hex);
  if (k && !label) return `<a class="label" href="#/address/${esc(a)}" title="${esc(a)}">${esc(k[0])}</a>`;
  return `<a class="mono" href="#/address/${esc(a)}">${esc(label || short(a, 8))}</a>`;
};

// ---------------------------------------------------------------- data

async function loadValidators() {
  const r = await api("/cosmos/staking/v1beta1/validators?pagination.limit=200");
  const map = {};
  for (const v of r.validators) {
    const key = Uint8Array.from(atob(v.consensus_pubkey.key), (c) => c.charCodeAt(0));
    map[(await sha256Hex(key)).slice(0, 40)] = v;
  }
  validatorsByCons = map;
  return r.validators;
}
const proposerName = (hex) => validatorsByCons?.[hex]?.description?.moniker || short(hex, 6);

function ethHashFromEvents(events) {
  for (const e of events || []) if (e.type === "ethereum_tx")
    for (const a of e.attributes || []) if (a.key === "ethereumTxHash") return a.value;
  return null;
}
function txSummary(t) {
  const msgs = t.tx?.body?.messages || [];
  const types = [...new Set(msgs.map((m) => msgType(m["@type"])))];
  const ethHash = ethHashFromEvents(t.events);
  return { hash: t.txhash, height: t.height, time: t.timestamp, ok: t.code === 0, types, ethHash, msgs };
}

// ---------------------------------------------------------------- views

function setNav(name) {
  document.querySelectorAll("nav a").forEach((a) => a.classList.toggle("on", a.dataset.nav === name));
}
const statTile = (k, v) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`;
const statusTag = (ok) => (ok ? '<span class="tag ok">success</span>' : '<span class="tag bad">failed</span>');
const kind = (s) => (s.ethHash ? '<span class="tag evm">EVM</span>' : '<span class="tag gold">Cosmos</span>');

// Batch-reads EVM transactions so lists can show from, to and value.
async function ethTxs(hashes) {
  if (!hashes.length) return {};
  const r = await fetch("/eth", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(hashes.slice(0, 20).map((h, i) => ({ jsonrpc: "2.0", id: i + 1, method: "eth_getTransactionByHash", params: [h] }))) });
  const out = {};
  try { for (const j of await r.json()) if (j.result) out[j.result.hash.toLowerCase()] = j.result; } catch { /* lists fall back to the type */ }
  return out;
}
const shortLink = (a) => { const f = addrForms(a); return addrLink(a, f && known(f.hex) ? undefined : short(a, 4)); };
const flow = (tx) => tx ? `<span class="flow">${shortLink(tx.from)} <span class="muted">→</span> ${tx.to ? shortLink(tx.to) : '<span class="tag evm">new contract</span>'}</span>` : "";
function txRow(s, evm) {
  const tx = s.ethHash ? evm[s.ethHash.toLowerCase()] : null;
  const val = tx && BigInt(tx.value || "0x0") > 0n ? `<div class="small">${luxe(tx.value)}</div>` : "";
  return `<tr>
    <td><a class="mono" href="#/tx/${esc(s.ethHash || s.hash)}">${esc(short(s.ethHash || s.hash, 6))}</a><div class="muted small">${s.time ? ago(s.time) : ""}</div></td>
    <td>${tx ? flow(tx) + val : `${kind(s)} <span class="muted">${esc(s.types.join(", "))}</span>`}</td>
    <td>${statusTag(s.ok)}</td></tr>`;
}
// ---------------------------------------------------------------- charts on the home page

const RANGES = [["day", "24 hours"], ["week", "7 days"], ["all", "Since launch"]];
const secs = (v) => `${v.toFixed(2)} s`;
const whole = (word) => (v) => `${v.toLocaleString("en-US")} ${word}${v === 1 ? "" : "s"}`;
let chartRange = "all", chartTables = false, chartTimer = 0;
const chartCard = (id, name, about) => `<div class="card chartcard"><div class="hd"><h2>${name}</h2><b class="figure" id="${id}-fig"></b></div>
  <p class="muted small about">${about}</p><div id="${id}"></div><div class="tableview" id="${id}-table" hidden></div></div>`;

const chartsSection = () => `<section id="charts" aria-label="LuxeChain in graphs">
  <div class="charthead"><h2 class="big">LuxeChain in graphs</h2>
    <div class="ranges" role="group" aria-label="Time range">${RANGES.map(([k, n]) => `<button type="button" data-range="${k}" aria-pressed="${k === chartRange}">${n}</button>`).join("")}</div>
    <button type="button" class="btn" id="tableBtn" aria-pressed="false">Show as tables</button></div>
  <div class="chartgrid" id="chartgrid">
    ${chartCard("c-tx", "Transactions", '<span class="per">Each day</span>')}
    ${chartCard("c-total", "Total transactions", "All transactions on LuxeChain so far")}
    ${chartCard("c-time", "Block time", "Average seconds between blocks. The axis is zoomed in to show small changes")}
    ${chartCard("c-blocks", "Blocks made", '<span class="per">Each day</span>')}
  </div><p class="muted small" id="chartmsg" role="status"></p></section>`;

async function loadCharts() {
  clearTimeout(chartTimer);
  const range = chartRange, grid = document.getElementById("chartgrid");
  if (!grid) return;
  grid.classList.add("loading");
  const msg = document.getElementById("chartmsg");
  try {
    const d = await getJSON("/charts/" + range);
    if (range !== chartRange || !document.body.contains(grid)) return;
    msg.textContent = "Lighter columns are periods still in progress, or the part-day LuxeChain launched. Times are UTC.";
    drawCharts(d);
  } catch {
    if (range === chartRange) msg.textContent = "The history graphs couldn't load. Trying again in a minute.";
  } finally {
    if (range === chartRange) { grid.classList.remove("loading"); clearTimeout(chartTimer); chartTimer = setTimeout(loadCharts, 60000); }
  }
}
function drawCharts(d) {
  const utc = (t, o) => new Date(t).toLocaleString("en-US", { timeZone: "UTC", ...o });
  const day = (t) => utc(t, { month: "short", day: "numeric" }), clock = (t) => utc(t, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const hourly = d.unit === "hour";
  const cols = d.columns.map((c) => ({ ...c, axis: hourly ? clock(c.t) : day(c.t),
    label: hourly ? `${day(c.t)}, ${clock(c.t)}–${clock(c.end)}` : d.unitDays > 1 ? `${day(c.t)} – ${day(c.end - 1)}` : utc(c.t, { weekday: "short", month: "short", day: "numeric" }),
    note: c.partial ? (c.end > Date.now() ? "so far" : "launch day") : "" }));
  const per = hourly ? "Each hour" : d.unitDays > 1 ? `Every ${d.unitDays} days` : "Each day";
  document.querySelectorAll("#charts .per").forEach((e) => { e.textContent = per; });
  let sum = d.txsBefore;
  // Each total is drawn at the moment its period ended, starting from what came before.
  const now = Date.now(), first = cols.length ? Math.max(cols[0].t, d.launched) : now;
  const totals = [{ t: first, value: sum, label: d.range === "all" ? "Launch" : `${day(first)}, ${clock(first)}`, axis: "" },
    ...cols.map((c) => ({ t: Math.min(c.end, now), axis: "", label: c.end > now ? "Now" : hourly ? `By ${day(c.end)}, ${clock(c.end)}` : `By the end of ${day(c.end - 1)}`, value: (sum += c.txs) }))];
  const times = d.blockTime.map((p) => ({ t: p.t, value: p.seconds, axis: hourly ? clock(p.t) : day(p.t), label: `${day(p.t)}, ${clock(p.t)}`, note: `blocks ${p.from.toLocaleString("en-US")}–${p.to.toLocaleString("en-US")}` }));
  const made = d.blockTime.reduce((a, p) => a + p.to - p.from, 0);
  const avg = made ? d.blockTime.reduce((a, p) => a + p.seconds * (p.to - p.from), 0) / made : 0;
  const add = (k) => cols.reduce((a, c) => a + c[k], 0);
  const show = (id, points, figure, opts) => {
    document.getElementById(id + "-fig").textContent = figure;
    const plot = document.getElementById(id), tbl = document.getElementById(id + "-table");
    plot.hidden = chartTables || !points.length; tbl.hidden = !chartTables;
    if (points.length && !chartTables) Charts.draw(plot, points, opts);
    Charts.table(tbl, points, opts);
  };
  show("c-tx", cols.map((c) => ({ ...c, value: c.txs })), add("txs").toLocaleString("en-US"), { type: "columns", name: "Transactions", format: whole("transaction"), whole: true, key: d.range });
  show("c-total", totals, sum.toLocaleString("en-US"), { type: "line", name: "Total transactions", format: whole("transaction"), whole: true, time: true, key: d.range });
  show("c-time", times, avg ? secs(avg) : "—", { type: "line", name: "Block time", format: secs, time: true, zoom: true, minSpan: 0.1, tick: (v) => v.toFixed(2) + " s", key: d.range, average: avg, averageLabel: `Average ${secs(avg)}` });
  show("c-blocks", cols.map((c) => ({ ...c, value: c.blocks })), add("blocks").toLocaleString("en-US"), { type: "columns", name: "Blocks made", format: whole("block"), whole: true, key: d.range });
}
document.addEventListener("click", (ev) => {
  const r = ev.target.closest("[data-range]");
  if (r) {
    chartRange = r.dataset.range;
    document.querySelectorAll("[data-range]").forEach((b) => b.setAttribute("aria-pressed", b === r));
    loadCharts();
  } else if (ev.target.id === "tableBtn") {
    chartTables = !chartTables;
    ev.target.setAttribute("aria-pressed", chartTables);
    ev.target.textContent = chartTables ? "Show as graphs" : "Show as tables";
    loadCharts();
  }
});

async function viewHome() {
  setNav("home"); await loadNet(); title("");
  const st = await rpc("/status");
  const h = Number(st.sync_info.latest_block_height);
  if (!validatorsByCons) await loadValidators();
  const [chain, supply, pool, gasPrice, bonded, txs] = await Promise.all([
    // The node gives 20 block headers at a time.
    Promise.all([0, 1, 2].map((i) => h - i * 20 > 0 ? rpc(`/blockchain?minHeight=${Math.max(1, h - i * 20 - 19)}&maxHeight=${h - i * 20}`) : { block_metas: [] }))
      .then((r) => ({ block_metas: r.flatMap((x) => x.block_metas) })),
    api(`/cosmos/bank/v1beta1/supply/by_denom?denom=${NATIVE}`),
    api("/cosmos/staking/v1beta1/pool"),
    eth("eth_gasPrice").catch(() => null),
    api("/cosmos/staking/v1beta1/validators?status=BOND_STATUS_BONDED&pagination.count_total=true&pagination.limit=1"),
    api(`/cosmos/tx/v1beta1/txs?query=${encodeURIComponent("tx.height>=1")}&order_by=ORDER_BY_DESC&limit=10&pagination.limit=10`).catch(() => ({ tx_responses: [] })),
  ]);
  const metas = [...chain.block_metas].sort((a, b) => Number(a.header.height) - Number(b.header.height));
  const times = metas.map((m) => new Date(m.header.time).getTime());
  const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000);
  const avg = gaps.length ? gaps.reduce((a, b) => a + b, 0) / gaps.length : 0;
  const total = BigInt(supply.amount.amount), staked = BigInt(pool.pool.bonded_tokens);
  const stakedPct = total ? Number((staked * 10000n) / total) / 100 : 0;
  const summaries = (txs.tx_responses || []).slice(0, 10).map(txSummary);
  const evm = await ethTxs(summaries.filter((s) => s.ethHash).map((s) => s.ethHash));
  const recent = [...metas].reverse().slice(0, 10);

  const parts = {
    height: h.toLocaleString(),
    stats: `
      ${statTile("Block time", avg ? avg.toFixed(1) + "s" : "—")}
      ${statTile("Validators", `${bonded.pagination?.total ?? "—"} bonded`)}
      ${statTile("Total supply (LUXE)", fmtUnits(total, 18, 0))}
      ${statTile("Staked", stakedPct.toFixed(2) + "%")}
      ${statTile("Gas price", gasPrice ? (Number(BigInt(gasPrice)) / 1e9).toFixed(3) + " gwei" : "—")}
      ${statTile("Inflation", "0%")}`,
    blocks: recent.map((m) => `<tr>
      <td><a href="#/block/${m.header.height}">${Number(m.header.height).toLocaleString()}</a></td>
      <td class="muted age">${ago(m.header.time)}</td>
      <td>${esc(proposerName(m.header.proposer_address))}</td>
      <td class="num">${m.num_txs > 0 ? `<b>${m.num_txs}</b>` : '<span class="muted">0</span>'}</td></tr>`).join(""),
    txs: summaries.length ? summaries.map((s) => txRow(s, evm)).join("") : "",
  };

  // First visit: build the page. Afterwards: update only the parts that change, so nothing flickers.
  if (!document.getElementById("home")) {
    $view.innerHTML = `<div id="home">
      <section class="hero card">
        <div>
          <div class="eyebrow">LuxeChain ${NET.mainnet ? "Mainnet" : "Testnet"} · LuxeChain</div>
          <div class="bignum"><span class="dot live"></span><span id="h-height"></span></div>
          <div class="muted">Latest block · a new one about every ${avg ? avg.toFixed(0) : 5} seconds, final as soon as it's made</div>
        </div>
        <div class="chart"><div id="h-chart"></div><div class="muted small" id="h-chartnote"></div></div>
      </section>
      <div class="stats" id="h-stats"></div>
      <div class="card netcard">
        <div class="facts"><span>EVM chain ID <b>${NET.evmId}</b></span><span>RPC <b class="mono">${esc(NET.rpc)}</b>${copyBtn(NET.rpc)}</span>
          ${NET.mainnet ? '<span><a href="#/supply">Where are the 1,000,000,000 LUXE? →</a></span>' : ""}</div>
        ${window.ethereum ? '<button class="btn primary" type="button" id="addNet">Add to wallet</button>' : ""}
      </div>
      ${chartsSection()}
      <div class="grid2" style="margin-top:20px">
        <div class="card"><div class="hd"><h2>Latest blocks</h2><span class="muted small">live</span></div>
          <table><thead><tr><th>Block</th><th>Age</th><th>Proposer</th><th class="num">Txs</th></tr></thead><tbody id="h-blocks"></tbody></table></div>
        <div class="card"><div class="hd"><h2>Latest transactions</h2></div><div id="h-txwrap"></div></div>
      </div></div>`;
    loadCharts();
    const add = document.getElementById("addNet");
    if (add) add.onclick = async () => {
      try {
        await window.ethereum.request({ method: "wallet_addEthereumChain", params: [{ chainId: "0x" + NET.evmId.toString(16),
          chainName: NET.mainnet ? "LuxeChain" : "LuxeChain Testnet", nativeCurrency: { name: "LuxeCoin", symbol: "LUXE", decimals: 18 },
          rpcUrls: [NET.rpc], blockExplorerUrls: [location.origin] }] });
        add.textContent = "Added ✓";
      } catch (e) { add.textContent = e && e.code === 4001 ? "Cancelled" : "Couldn't add"; }
    };
  }
  const set = (id, html) => { const el = document.getElementById(id); if (el && el.innerHTML !== html) el.innerHTML = html; };
  const prev = document.getElementById("h-height").textContent;
  set("h-height", parts.height);
  if (prev && prev !== parts.height) { const el = document.getElementById("h-height"); el.classList.remove("tick"); void el.offsetWidth; el.classList.add("tick"); }
  set("h-stats", parts.stats);
  if (gaps.length) Charts.draw(document.getElementById("h-chart"), gaps.map((g, i) => ({ value: g, axis: "", label: `Block ${Number(metas[i + 1].header.height).toLocaleString("en-US")}`, note: ago(times[i + 1]) })),
    { type: "line", zoom: true, minSpan: 0.12, name: `Time between the last ${gaps.length} blocks`, format: secs, height: 150, axes: false, average: avg, averageLabel: `Average ${secs(avg)}` });
  set("h-chartnote", `Seconds between the last ${gaps.length} blocks, live`);
  set("h-blocks", parts.blocks);
  set("h-txwrap", parts.txs ? `<table><thead><tr><th>Transaction</th><th>From → To · value</th><th>Status</th></tr></thead><tbody>${parts.txs}</tbody></table>`
                            : '<div class="empty">No transactions yet</div>');
  refreshTimer = setTimeout(route, 5000);
}

// Where all 1,000,000,000 LUXE are, and the bridge switch-on status (mainnet).
const SWITCH_ON_OP = "0x59bcdd9e444a0bb03a1bd08e694a89fc25c1659d2ae753fcd9494d244c149cbc";
const TIMELOCK = "0xe48e34130266c7ab31eac97bb4ee2924abaa00c3";
async function viewSupply() {
  setNav("supply"); await loadNet(); title("Supply & bridge");
  const bal = (a) => api(`/cosmos/bank/v1beta1/balances/${addrForms(a).bech}/by_denom?denom=${NATIVE}`).then((r) => BigInt(r.balance.amount)).catch(() => 0n);
  const [supply, pool, community, treasury, reserve, ts] = await Promise.all([
    api(`/cosmos/bank/v1beta1/supply/by_denom?denom=${NATIVE}`).then((r) => BigInt(r.amount.amount)),
    api("/cosmos/staking/v1beta1/pool").then((r) => BigInt(r.pool.bonded_tokens) + BigInt(r.pool.not_bonded_tokens)),
    api("/cosmos/distribution/v1beta1/community_pool").then((r) => BigInt((r.pool.find((c) => c.denom === NATIVE)?.amount || "0").split(".")[0])).catch(() => 0n),
    NET.mainnet ? bal("0x173bd5b45a1c42ca4b94941dd382c22ade5f2dca") : 0n,
    NET.mainnet ? bal("0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf") : 0n,
    NET.mainnet ? ethCallUint(TIMELOCK, "0xd45c4435" + SWITCH_ON_OP.slice(2)) : null,
  ]);
  const rows = NET.mainnet ? [
    ["Team treasury (Safe)", treasury, "0x173bd5b45a1c42ca4b94941dd382c22ade5f2dca", "a"],
    ["Bridge to Base", reserve, "0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf", "b"],
    ["Staked with validators", pool, null, "c"],
    ["Community pool", community, null, "d"],
  ] : [["Staked with validators", pool, null, "c"], ["Community pool", community, null, "d"]];
  const named = rows.reduce((a, r) => a + r[1], 0n);
  rows.push(["Everyone else", supply > named ? supply - named : 0n, null, "e"]);
  const pct = (v) => (supply ? Number((v * 1000000n) / supply) / 10000 : 0);
  const bar = rows.map(([n, v, , c]) => `<span class="seg ${c}" style="width:${Math.max(pct(v), v > 0n ? 0.4 : 0)}%" title="${esc(n)}: ${pct(v)}%"></span>`).join("");
  const table = rows.map(([n, v, a, c]) => `<tr><td><span class="sw ${c}"></span>${a ? addrLink(a, n) : esc(n)}</td>
    <td class="num">${fmtUnits(v, 18, 0)} LUXE</td><td class="num muted">${v > 0n && pct(v) < 0.0001 ? "&lt;0.0001" : pct(v).toFixed(pct(v) < 0.01 && v > 0n ? 4 : 2)}%</td></tr>`).join("");

  let bridge = "";
  if (NET.mainnet) {
    const t = ts == null ? null : Number(ts);
    const when = t > 1 ? new Date(t * 1000) : null;
    const status = t === 1 ? '<span class="tag ok">switched on</span>' : when ? (when <= new Date() ? '<span class="tag gold">ready to switch on</span>' : '<span class="tag gold">scheduled</span>') : '<span class="tag">not scheduled</span>';
    bridge = `<div class="card"><div class="hd"><h2>Base ⇄ LuxeChain bridge</h2>${status}</div>
      <div class="bridgebox">
        ${when && when > new Date() ? `<div class="count" id="countdown" data-t="${t}"></div><div class="muted">until the bridge can switch on, ${esc(when.toUTCString().replace(":00 GMT", " UTC").replace(" GMT", " UTC"))}</div>` : ""}
        ${t === 1 ? '<div class="count">Live</div><div class="muted">LUXE moves between Base and LuxeChain. Both sides always add up to 1,000,000,000.</div>' : ""}
        ${t === 1 ? `<p class="muted">LUXE locked on Base is released here by ${addrLink("0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf")}, and returns the same way. Any change to the bridge waits 3 days in the public timelock (${addrLink(TIMELOCK)}), and the guardian Safe can cancel it.</p>` : `<p class="muted">The switch-on has waited in the public bridge timelock (${addrLink(TIMELOCK)}) for 3 days. Until it runs, the guardian Safe can cancel it. After it runs, LUXE locked on Base is released here by ${addrLink("0x5234c9ae0ac049ea3e67726fc6bd94fcad3782bf")}, and returns the same way.</p>`}
      </div></div>`;
  }
  $view.innerHTML = `<h1>Supply ${NET.mainnet ? "&amp; bridge" : ""}</h1>
    <p class="sub">${fmtUnits(supply, 18, 0)} LUXE exist on this chain, and no more can ever be created: inflation is 0%.</p>
    <div class="card"><div class="supplybar">${bar}</div><table>${table}</table></div>
    ${bridge}${ts === 1n ? bridgeSection(supply, reserve) : ""}`;
  bridgeTables = false;
  if (ts === 1n) loadBridge();
  const cd = document.getElementById("countdown");
  if (cd) {
    const tick = () => {
      const s = Math.max(0, Math.floor(Number(cd.dataset.t) - Date.now() / 1000));
      cd.textContent = `${Math.floor(s / 86400)}d ${String(Math.floor(s / 3600) % 24).padStart(2, "0")}h ${String(Math.floor(s / 60) % 60).padStart(2, "0")}m ${String(s % 60).padStart(2, "0")}s`;
      if (s > 0 && document.body.contains(cd)) refreshTimer = setTimeout(tick, 1000);
    };
    tick();
  }
}

// Bridge graphs on the Supply & bridge page, from every transfer the bridge contract has recorded.
const BRIDGE_WAYS = ["LuxeChain → Base", "Base → LuxeChain"];
let bridgeTables = false;
const bridgeSection = (supply, reserve) => `<section id="bridgecharts" aria-label="Bridge graphs">
  <div class="charthead"><h2 class="big">The bridge in graphs</h2>
    <div class="legend">${BRIDGE_WAYS.map((n, i) => `<span><i class="key s${i}"></i>${n}</span>`).join("")}</div>
    <button type="button" class="btn" id="bridgeTableBtn" aria-pressed="false">Show as tables</button></div>
  <div class="stats four">
    ${statTile("On LuxeChain", fmtUnits(supply - reserve, 18, 2))}${statTile("Held by the bridge", fmtUnits(reserve, 18, 2))}
    <div class="stat"><div class="k">Transfers</div><div class="v" id="b-count">…</div></div><div class="stat"><div class="k">LUXE moved</div><div class="v" id="b-moved">…</div></div></div>
  <div class="chartgrid">
    ${chartCard("b-num", "Transfers", '<span class="per">Each day</span>, in each direction')}
    ${chartCard("b-amt", "LUXE moved", '<span class="per">Each day</span>, in each direction')}
  </div><p class="muted small" id="bridgemsg" role="status"></p>
  <div class="card" id="b-list" hidden><div class="hd"><h2>Latest bridge transfers</h2></div><div id="b-rows"></div></div></section>`;

async function loadBridge() {
  const msg = document.getElementById("bridgemsg");
  if (!msg) return;
  let d;
  try { d = await getJSON("/charts/bridge"); } catch { if (msg.isConnected) msg.textContent = "The bridge history couldn't load. Refresh the page to try again."; return; }
  if (!msg.isConnected || !d.live) return;
  document.getElementById("b-count").textContent = d.count.toLocaleString("en-US");
  document.getElementById("b-moved").textContent = fmtUnits(d.moved);
  document.querySelectorAll("#bridgecharts .per").forEach((e) => { e.textContent = d.unitDays > 1 ? `Every ${d.unitDays} days` : "Each day"; });
  const num = (v) => Number(v) / 1e18, day = (t, o) => new Date(t).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...o });
  const cols = d.columns.map((c) => ({ axis: day(c.t), label: d.unitDays > 1 ? `${day(c.t)} – ${day(c.end - 1)}` : day(c.t, { weekday: "short" }), partial: c.partial, note: c.partial ? "so far" : "", c }));
  const show = (id, points, opts) => {
    const plot = document.getElementById(id), tbl = document.getElementById(id + "-table");
    plot.hidden = bridgeTables; tbl.hidden = !bridgeTables;
    if (!bridgeTables) Charts.draw(plot, points, opts);
    Charts.table(tbl, points, opts);
  };
  const split = (a, b) => cols.map((p) => ({ ...p, parts: [a(p.c), b(p.c)], value: a(p.c) + b(p.c) }));
  const draw = () => {
    show("b-num", split((c) => c.toBase, (c) => c.toLuxe), { type: "columns", series: BRIDGE_WAYS, name: "Transfers", format: whole("transfer"), whole: true });
    show("b-amt", split((c) => num(c.toBaseAmount), (c) => num(c.toLuxeAmount)), { type: "columns", series: BRIDGE_WAYS, name: "LUXE moved", format: (v) => `${v.toLocaleString("en-US", { maximumFractionDigits: 4 })} LUXE` });
  };
  draw();
  document.getElementById("bridgeTableBtn").onclick = (ev) => {
    bridgeTables = !bridgeTables;
    ev.target.setAttribute("aria-pressed", bridgeTables);
    ev.target.textContent = bridgeTables ? "Show as graphs" : "Show as tables";
    draw();
  };
  msg.textContent = "Every transfer since the bridge switched on, read from the bridge contract on LuxeChain. Lighter columns are still in progress. Times are UTC.";
  if (d.latest.length) {
    document.getElementById("b-rows").innerHTML = `<table><thead><tr><th>Transaction</th><th>Direction</th><th class="hide-sm">Received by</th><th class="num">Amount</th></tr></thead><tbody>${d.latest.map((x) => `<tr>
      <td><a class="mono" href="#/tx/${esc(x.tx)}">${esc(short(x.tx, 6))}</a><div class="muted small">${ago(x.t)}</div></td><td>${BRIDGE_WAYS[x.toBase ? 0 : 1]}</td>
      <td class="hide-sm">${x.toBase ? `<a class="mono" href="https://basescan.org/address/${esc(x.who)}" rel="noopener">${esc(short(x.who, 4))}</a> <span class="muted">on Base</span>` : shortLink(x.who)}</td><td class="num">${luxe(x.amount)}</td></tr>`).join("")}</tbody></table>`;
    document.getElementById("b-list").hidden = false;
  }
}

async function viewBlock(height) {
  setNav(""); await loadNet(); title("Block " + height);
  if (!validatorsByCons) await loadValidators();
  const b = await rpc(`/block?height=${encodeURIComponent(height)}`);
  const hd = b.block.header;
  const hashes = await Promise.all((b.block.data.txs || []).map((t) => sha256Hex(Uint8Array.from(atob(t), (c) => c.charCodeAt(0)))));
  let txRows = "";
  if (hashes.length) {
    const resps = await Promise.all(hashes.map((x) => api(`/cosmos/tx/v1beta1/txs/${x}`).then((r) => r.tx_response).catch(() => null)));
    txRows = resps.map((t, i) => {
      if (!t) return `<tr><td class="mono">${esc(short(hashes[i], 8))}</td><td colspan="3" class="muted">not indexed</td></tr>`;
      const s = txSummary(t);
      return `<tr><td><a class="mono" href="#/tx/${esc(s.ethHash || s.hash)}">${esc(short(s.ethHash || s.hash, 8))}</a></td>
        <td>${kind(s)} <span class="muted">${esc(s.types.join(", "))}</span></td>
        <td class="num">${Number(t.gas_used).toLocaleString()}</td><td>${statusTag(s.ok)}</td></tr>`;
    }).join("");
  }
  const h = Number(hd.height);
  $view.innerHTML = `
    <h1>Block ${h.toLocaleString()}</h1>
    <p class="sub"><a href="#/block/${h - 1}">← ${(h - 1).toLocaleString()}</a> · <a href="#/block/${h + 1}">${(h + 1).toLocaleString()} →</a></p>
    <div class="card"><table class="kv">
      <tr><td>Hash</td><td class="mono">${esc(b.block_id.hash)}${copyBtn(b.block_id.hash)}</td></tr>
      <tr><td>Time</td><td>${esc(new Date(hd.time).toLocaleString())} <span class="muted">(${ago(hd.time)})</span></td></tr>
      <tr><td>Proposer</td><td>${esc(proposerName(hd.proposer_address))} <span class="mono muted">${esc(hd.proposer_address)}</span></td></tr>
      <tr><td>Transactions</td><td>${hashes.length}</td></tr>
      <tr><td>Signatures</td><td>${(b.block.last_commit?.signatures || []).filter((s) => s.signature).length} validators signed the previous block</td></tr>
      <tr><td>Chain</td><td>LuxeChain${NET.mainnet ? "" : " Testnet"}</td></tr>
    </table></div>
    <div class="card"><div class="hd"><h2>Transactions</h2></div>
      ${txRows ? `<table><tr><th>Hash</th><th>Type</th><th class="num">Gas used</th><th>Status</th></tr>${txRows}</table>` : '<div class="empty">Empty block</div>'}
    </div>`;
}

async function cosmosTxCard(t) {
  const s = txSummary(t);
  const fee = (t.tx?.auth_info?.fee?.amount || []).map(coin).join(", ") || "0";
  const memo = t.tx?.body?.memo;
  return `<div class="card"><div class="hd"><h2>Cosmos transaction</h2>${statusTag(s.ok)}</div><table class="kv">
      <tr><td>Hash</td><td class="mono">${esc(t.txhash)}</td></tr>
      <tr><td>Block</td><td><a href="#/block/${t.height}">${Number(t.height).toLocaleString()}</a> <span class="muted">${esc(t.timestamp ? ago(t.timestamp) : "")}</span></td></tr>
      <tr><td>Messages</td><td>${s.msgs.map((m) => `<span class="tag gold">${esc(msgType(m["@type"]))}</span>`).join(" ")}</td></tr>
      <tr><td>Fee</td><td>${fee}</td></tr>
      <tr><td>Gas used / wanted</td><td>${Number(t.gas_used).toLocaleString()} / ${Number(t.gas_wanted).toLocaleString()}</td></tr>
      ${memo ? `<tr><td>Memo</td><td>${esc(memo)}</td></tr>` : ""}
      ${!s.ok ? `<tr><td>Error</td><td style="color:var(--bad)">${esc(t.raw_log)}</td></tr>` : ""}
    </table></div>
    <div class="card"><div class="hd"><h2>Messages</h2></div><pre>${esc(JSON.stringify(s.msgs, null, 2))}</pre></div>`;
}

async function viewTx(hash) {
  setNav(""); await loadNet(); title("Transaction");
  let html = "";
  const isEth = /^0x[0-9a-fA-F]{64}$/.test(hash);
  if (isEth) {
    const [tx, rc] = await Promise.all([eth("eth_getTransactionByHash", [hash]), eth("eth_getTransactionReceipt", [hash])]);
    if (tx) {
      const ok = rc ? rc.status === "0x1" : null;
      const gasUsed = rc ? BigInt(rc.gasUsed) : 0n;
      const price = BigInt(rc?.effectiveGasPrice || tx.gasPrice || "0x0");
      const transfers = (rc?.logs || []).filter((l) => l.topics[0] === TRANSFER_TOPIC && l.topics.length === 3).map((l) => `<tr>
          <td>${addrLink("0x" + l.topics[1].slice(26))}</td><td>${addrLink("0x" + l.topics[2].slice(26))}</td>
          <td class="num">${esc(fmtUnits(l.data))}</td><td>${addrLink(l.address, l.address.toLowerCase() === NATIVE_ERC20 ? "LUXE (native)" : short(l.address, 6))}</td></tr>`).join("");
      html += `<h1>Transaction</h1><p class="sub mono">${esc(hash)}${copyBtn(hash)}</p>
        <div class="card"><div class="hd"><h2>Ethereum transaction</h2>${ok === null ? '<span class="tag">pending</span>' : statusTag(ok)}</div><table class="kv">
          <tr><td>Block</td><td>${tx.blockNumber ? `<a href="#/block/${hexToNum(tx.blockNumber)}">${hexToNum(tx.blockNumber).toLocaleString()}</a>` : "pending"}</td></tr>
          <tr><td>From</td><td>${addrLink(tx.from, tx.from)}${known(tx.from) ? ` <span class="tag gold">${esc(known(tx.from)[0])}</span>` : ""}</td></tr>
          <tr><td>To</td><td>${tx.to ? addrLink(tx.to, tx.to) + (known(tx.to) ? ` <span class="tag gold">${esc(known(tx.to)[0])}</span>` : "") : `<span class="tag evm">contract creation</span> ${rc?.contractAddress ? addrLink(rc.contractAddress, rc.contractAddress) : ""}`}</td></tr>
          <tr><td>Value</td><td>${luxe(tx.value)}</td></tr>
          <tr><td>Fee</td><td>${luxe(gasUsed * price)} <span class="muted">(${gasUsed.toLocaleString()} gas × ${(Number(price) / 1e9).toFixed(4)} gwei)</span></td></tr>
          <tr><td>Nonce · Type</td><td>${hexToNum(tx.nonce)} · ${hexToNum(tx.type) === 2 ? "EIP-1559" : "legacy"}</td></tr>
          <tr><td>Input data</td><td class="mono">${tx.input === "0x" ? '<span class="muted">none (plain transfer)</span>' : esc(short(tx.input, 20)) + ` <span class="muted">(${(tx.input.length - 2) / 2} bytes)</span>`}</td></tr>
          <tr><td>Logs</td><td>${(rc?.logs || []).length}</td></tr>
        </table></div>
        ${transfers ? `<div class="card"><div class="hd"><h2>Token transfers</h2></div><table><tr><th>From</th><th>To</th><th class="num">Amount</th><th>Token</th></tr>${transfers}</table></div>` : ""}`;
      return ($view.innerHTML = html);
    }
  }
  const cosmosHash = hash.replace(/^0x/, "").toUpperCase();
  try {
    const r = await api(`/cosmos/tx/v1beta1/txs/${cosmosHash}`);
    const ethHash = ethHashFromEvents(r.tx_response.events);
    if (ethHash && !isEth) return (location.hash = `#/tx/${ethHash}`);
    html = `<h1>Transaction</h1><p class="sub mono">${esc(cosmosHash)}${copyBtn(cosmosHash)}</p>${await cosmosTxCard(r.tx_response)}`;
  } catch (e) {
    html = `<h1>Transaction</h1><div class="err">No transaction found for <span class="mono">${esc(hash)}</span>.</div>`;
  }
  $view.innerHTML = html;
}

async function ethCallString(to, selector) {
  try {
    const r = await eth("eth_call", [{ to, data: selector }, "latest"]);
    if (!r || r === "0x") return null;
    const len = Number(BigInt("0x" + r.slice(66, 130)));
    const hex = r.slice(130, 130 + len * 2);
    return decodeURIComponent(hex.replace(/../g, "%$&"));
  } catch { return null; }
}
async function ethCallUint(to, selector) {
  try { const r = await eth("eth_call", [{ to, data: selector }, "latest"]); return r && r !== "0x" ? BigInt(r) : null; } catch { return null; }
}

async function viewAddress(input) {
  setNav(""); await loadNet(); title("Address");
  const f = addrForms(input);
  if (!f) return ($view.innerHTML = `<div class="err">Not a valid LuxeChain address: <span class="mono">${esc(input)}</span></div>`);
  const q = (k, v) => encodeURIComponent(`${k}='${v}'`);
  const [bals, code, nonce, dels, sent, recv, evmIn] = await Promise.all([
    api(`/cosmos/bank/v1beta1/balances/${f.bech}`).catch(() => ({ balances: [] })),
    eth("eth_getCode", [f.hex, "latest"]).catch(() => "0x"),
    eth("eth_getTransactionCount", [f.hex, "latest"]).catch(() => "0x0"),
    api(`/cosmos/staking/v1beta1/delegations/${f.bech}`).catch(() => ({ delegation_responses: [] })),
    api(`/cosmos/tx/v1beta1/txs?query=${q("message.sender", f.bech)}&order_by=ORDER_BY_DESC&pagination.limit=15`).catch(() => ({ tx_responses: [] })),
    api(`/cosmos/tx/v1beta1/txs?query=${q("transfer.recipient", f.bech)}&order_by=ORDER_BY_DESC&pagination.limit=15`).catch(() => ({ tx_responses: [] })),
    // EVM calls/transfers to this address (the event stores the EIP-55 checksummed form)
    api(`/cosmos/tx/v1beta1/txs?query=${q("ethereum_tx.recipient", toChecksumAddress(f.hex))}&order_by=ORDER_BY_DESC&pagination.limit=15`).catch(() => ({ tx_responses: [] })),
  ]);
  const isContract = code && code !== "0x";
  const native = bals.balances.find((b) => b.denom === NATIVE)?.amount || "0";
  const others = bals.balances.filter((b) => b.denom !== NATIVE);

  let token = "";
  if (isContract) {
    const [name, symbol, decimals, supply] = await Promise.all([
      ethCallString(f.hex, "0x06fdde03"), ethCallString(f.hex, "0x95d89b41"),
      ethCallUint(f.hex, "0x313ce567"), ethCallUint(f.hex, "0x18160ddd")]);
    if (symbol) token = `<tr><td>Token</td><td>${esc(name)} (${esc(symbol)}) · ${decimals ?? "?"} decimals · supply ${esc(fmtUnits(supply ?? 0n, Number(decimals ?? 18n), 2))}</td></tr>`;
  }
  const seen = new Set();
  const txs = [...(sent.tx_responses || []), ...(recv.tx_responses || []), ...(evmIn.tx_responses || [])]
    .filter((t) => !seen.has(t.txhash) && seen.add(t.txhash))
    .sort((a, b) => Number(b.height) - Number(a.height)).slice(0, 20).map(txSummary);
  const evmTx = await ethTxs(txs.filter((s) => s.ethHash).map((s) => s.ethHash));
  const delRows = (dels.delegation_responses || []).map((d) => `<tr><td class="mono">${esc(short(d.delegation.validator_address, 10))}</td><td class="num">${luxe(d.balance.amount)}</td></tr>`).join("");

  const k = known(f.hex);
  if (k) title(k[0]);
  $view.innerHTML = `
    <h1>${k ? esc(k[0]) : isContract ? "Contract" : "Account"} ${k ? `<span class="tag gold">${isContract ? "contract" : "account"}</span>` : ""}</h1>
    ${k && f.hex !== NATIVE_ERC20 ? `<p class="sub">${esc(k[1])}</p>` : ""}
    ${f.hex === NATIVE_ERC20
      ? `<div class="warn"><b>Native LUXE ERC-20.</b> Use it from smart contracts and wallets with
         <span class="mono">transfer()</span>, <span class="mono">approve()</span> or
         <span class="mono">deposit()</span>. No key controls this address, so the chain refuses Cosmos
         bank, vesting, reward and IBC transfers to it.</div>`
      : k ? "" : `<p class="sub">${isContract ? "A smart contract. Its address works in both formats." : "One account, two address formats. Same key, same balance."}</p>`}
    <div class="card"><table class="kv">
      <tr><td>Ethereum address</td><td class="mono">${esc(toChecksumAddress(f.hex))}${copyBtn(toChecksumAddress(f.hex))}</td></tr>
      <tr><td>LuxeChain address</td><td class="mono">${esc(f.bech)}${copyBtn(f.bech)}</td></tr>
      ${f.valoper ? `<tr><td>Validator operator</td><td class="mono">${esc(f.valoper)}</td></tr>` : ""}
      <tr><td>LUXE balance</td><td><b>${luxe(native)}</b></td></tr>
      ${others.length ? `<tr><td>Other assets</td><td>${others.map(coin).join("<br>")}</td></tr>` : ""}
      <tr><td>Type</td><td>${isContract ? `<span class="tag evm">smart contract</span> <span class="muted">${(code.length - 2) / 2} bytes</span>` : '<span class="tag">account</span>'}${f.hex === NATIVE_ERC20 ? ' <span class="tag gold">native LUXE ERC-20</span>' : ""}</td></tr>
      ${token}
      <tr><td>EVM nonce</td><td>${hexToNum(nonce)}</td></tr>
    </table></div>
    ${delRows ? `<div class="card"><div class="hd"><h2>Staked</h2></div><table><tr><th>Validator</th><th class="num">Amount</th></tr>${delRows}</table></div>` : ""}
    <div class="card"><div class="hd"><h2>Recent transactions</h2></div>
      ${txs.length ? `<table><tr><th>Transaction</th><th>From → To · value</th><th>Status</th></tr>${txs.map((s) => txRow(s, evmTx)).join("")}</table>`
        : '<div class="empty">No indexed transactions</div>'}
    </div>`;
}

async function viewValidators() {
  setNav("validators"); await loadNet(); title("Validators");
  const vals = await loadValidators();
  const pool = await api("/cosmos/staking/v1beta1/pool");
  const bonded = BigInt(pool.pool.bonded_tokens) || 1n;
  const rank = { BOND_STATUS_BONDED: 0, BOND_STATUS_UNBONDING: 1, BOND_STATUS_UNBONDED: 2 };
  vals.sort((a, b) => rank[a.status] - rank[b.status] || (BigInt(b.tokens) > BigInt(a.tokens) ? 1 : -1));
  const rows = vals.map((v, i) => {
    const power = v.status === "BOND_STATUS_BONDED" ? Number((BigInt(v.tokens) * 10000n) / bonded) / 100 : 0;
    const st = v.jailed ? '<span class="tag bad">jailed</span>' : v.status === "BOND_STATUS_BONDED" ? '<span class="tag ok">active</span>' : '<span class="tag">inactive</span>';
    const f = addrForms(v.operator_address);
    return `<tr><td class="muted">${i + 1}</td><td>${esc(v.description.moniker)}<br>${f ? addrLink(v.operator_address, short(v.operator_address, 8)) : ""}</td>
      <td>${st}</td><td class="num">${luxe(v.tokens)}</td><td class="num">${power.toFixed(2)}%</td>
      <td class="num hide-sm">${(Number(v.commission.commission_rates.rate) * 100).toFixed(1)}%</td></tr>`;
  }).join("");
  $view.innerHTML = `<h1>Validators</h1>
    <p class="sub">The chain keeps producing blocks while validators holding more than 2/3 of the stake are online.</p>
    <div class="card"><table><tr><th>#</th><th>Validator</th><th>Status</th><th class="num">Stake</th><th class="num">Voting power</th><th class="num hide-sm">Commission</th></tr>${rows}</table></div>`;
}

async function viewIBC() {
  setNav("ibc"); await loadNet(); title("IBC");
  const [ch, esc_] = await Promise.all([
    api("/ibc/core/channel/v1/channels?pagination.limit=100").catch(() => ({ channels: [] })),
    api(`/ibc/apps/transfer/v1/total_escrow/${NATIVE}`).catch(() => null),
  ]);
  const rows = await Promise.all((ch.channels || []).map(async (c) => {
    let peer = "—";
    try {
      const cs = await api(`/ibc/core/channel/v1/channels/${c.channel_id}/ports/${c.port_id}/client_state`);
      peer = cs.identified_client_state?.client_state?.chain_id || "—";
    } catch {
      // Client state unavailable (e.g. pruned); show the channel without its chain ID.
    }
    const ok = c.state === "STATE_OPEN";
    return `<tr><td class="mono">${esc(c.port_id)}/${esc(c.channel_id)}</td><td>${esc(peer)}</td>
      <td class="mono">${esc(c.counterparty.port_id)}/${esc(c.counterparty.channel_id || "—")}</td>
      <td>${ok ? '<span class="tag ok">open</span>' : `<span class="tag">${esc(c.state.replace("STATE_", "").toLowerCase())}</span>`}</td>
      <td class="muted">${esc(c.version)}</td></tr>`;
  }));
  $view.innerHTML = `<h1>IBC</h1>
    <p class="sub">Connections to other blockchains. LUXE sent out is locked in escrow here until it comes back.</p>
    <div class="stats" style="grid-template-columns:repeat(2,1fr)">
      ${statTile("Channels", (ch.channels || []).length)}
      ${statTile("LUXE in escrow", esc_ ? fmtUnits(esc_.amount.amount, 18, 2) + " LUXE" : "—")}
    </div>
    <div class="card">${rows.length ? `<table><tr><th>Channel</th><th>Connected chain</th><th>Counterparty</th><th>State</th><th>Version</th></tr>${rows.join("")}</table>`
      : '<div class="empty">No IBC channels yet. The IBC transfer module is built in and ready for its first connection.</div>'}</div>`;
}

// ---------------------------------------------------------------- routing & search

let lastRoute = null;
const skeleton = `<div class="card" style="padding:8px 16px">${'<div class="skel"></div>'.repeat(6)}</div>`;
async function route() {
  clearTimeout(refreshTimer);
  const [, page, arg] = (location.hash || "#/").split("/");
  if (location.hash !== lastRoute) { $view.innerHTML = skeleton; lastRoute = location.hash; window.scrollTo(0, 0); }
  try {
    if (!page) await viewHome();
    else if (page === "block") await viewBlock(decodeURIComponent(arg));
    else if (page === "tx") await viewTx(decodeURIComponent(arg));
    else if (page === "address") await viewAddress(decodeURIComponent(arg));
    else if (page === "validators") await viewValidators();
    else if (page === "ibc") await viewIBC();
    else if (page === "supply") await viewSupply();
    else $view.innerHTML = '<div class="err">Page not found.</div>';
  } catch (e) {
    $view.innerHTML = `<div class="err">Couldn't load this page: ${esc(e.message)}</div>`;
    if (!page) refreshTimer = setTimeout(route, 4000);
  }
}

document.getElementById("search").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const q = document.getElementById("q").value.trim();
  if (!q) return;
  if (/^\d+$/.test(q)) location.hash = `#/block/${q}`;
  else if (/^(0x)?[0-9a-fA-F]{64}$/.test(q)) location.hash = `#/tx/${q}`;
  else if (addrForms(q)) location.hash = `#/address/${q}`;
  else $view.innerHTML = `<div class="err">Enter a block height, a transaction hash, or an address (luxe1… or 0x…).</div>`;
});

async function heartbeat() {
  const dot = document.getElementById("netdot"), label = document.getElementById("netlabel");
  try {
    const st = await rpc("/status");
    dot.className = "dot live";
    label.textContent = `#${Number(st.sync_info.latest_block_height).toLocaleString()}`;
    if (!NET) loadNet().catch(() => {});
  } catch { dot.className = "dot down"; label.textContent = "node offline"; }
}

window.addEventListener("hashchange", route);
route();
heartbeat();
setInterval(heartbeat, 3000);
