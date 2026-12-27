// Small chart library shared by luxecoin.co and the LuxeChain Explorer (no dependencies): columns and
// lines drawn as SVG, with axes, a hover, touch and keyboard readout, and a table of the same numbers.
"use strict";

window.Charts = (() => {
  const NS = "http://www.w3.org/2000/svg";
  const HOUR = 3600e3, DAY = 24 * HOUR;
  let made = 0;
  const node = (tag, attrs = {}, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    if (parent) parent.appendChild(e);
    return e;
  };
  const html = (tag, cls, text, parent) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  };
  const utc = (t, o) => new Date(t).toLocaleString("en-US", { timeZone: "UTC", ...o });
  const day = (t) => utc(t, { month: "short", day: "numeric" });
  const clock = (t) => utc(t, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

  // Round axis values: steps of 1, 2 or 5 times a power of ten.
  function scale(lo, hi, count, whole) {
    if (!(hi > lo)) hi = lo + 1;
    const raw = (hi - lo) / count, p = 10 ** Math.floor(Math.log10(raw));
    let step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw * 0.999);
    if (whole) step = Math.max(1, Math.round(step));
    const out = [], tidy = (v) => Number(v.toPrecision(12));
    for (let i = Math.floor(lo / step + 1e-9); ; i++) { out.push(tidy(i * step)); if (i * step >= hi - step * 1e-6) break; }
    return out;
  }
  // Round times (UTC) that leave room for their labels.
  function timeTicks(from, to, most) {
    const step = [1, 2, 3, 4, 6, 12].map((h) => h * HOUR).concat([1, 2, 3, 7, 14, 30, 60, 90, 180, 365].map((d) => d * DAY)).find((s) => (to - from) / s <= most) || 730 * DAY;
    const out = [];
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) out.push([t, step >= DAY || t % DAY === 0 ? day(t) : clock(t)]);
    return out;
  }
  const compact = (v, top) => (top < 10000 ? v.toLocaleString("en-US", { maximumFractionDigits: 8 }) : v.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 }));
  const valuesOf = (p, opts) => (opts.series ? p.parts : [p.value]);

  // points: [{ label, axis, value, note, partial, parts, t }]
  //   parts: one number per opts.series (null = no reading); t: time in ms, used when opts.time is set
  // opts: { type: "columns" | "line", name, format, height, whole, series, hidden, time, zoom, minSpan,
  //         axes, average, averageLabel, tick, key }
  //   zoom: the axis starts near the lowest value instead of at zero (lines only)
  //   key: when it changes, the chart draws itself in again
  function draw(el, points, opts) {
    const st = (el._chart ||= { active: null, id: "plot" + ++made });
    const fresh = st.key !== (opts.key ?? "") || !st.ready;
    Object.assign(st, { points, opts, key: opts.key ?? "" });
    if (!st.ready) {
      st.ready = true;
      el.classList.add("plot");
      st.box = html("div", "plot-box", null, el);
      st.tip = html("div", "plot-tip", null, el);
      st.tip.hidden = true;
      st.box.tabIndex = 0;
      st.box.setAttribute("role", "group");
      const pick = (ev) => {
        const x = ev.clientX - st.box.getBoundingClientRect().left;
        if (!st.points.length || !st.x) return;
        let best = 0;
        for (let i = 1; i < st.points.length; i++) if (Math.abs(st.x(i) - x) < Math.abs(st.x(best) - x)) best = i;
        activate(el, best);
      };
      st.box.addEventListener("pointermove", pick);
      st.box.addEventListener("pointerdown", pick);
      st.box.addEventListener("pointerleave", () => activate(el, null));
      st.box.addEventListener("focus", () => { if (st.active == null && st.box.matches(":focus-visible")) activate(el, st.points.length - 1); });
      st.box.addEventListener("blur", () => activate(el, null));
      st.box.addEventListener("keydown", (ev) => {
        const n = st.points.length, at = st.active ?? n - 1;
        const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: n - 1 }[ev.key];
        if (ev.key === "Escape") return activate(el, null);
        if (to == null) return;
        ev.preventDefault();
        activate(el, Math.max(0, Math.min(n - 1, to)));
      });
      new ResizeObserver(() => { if (st.box.clientWidth !== st.width) render(el, false); }).observe(st.box);
    }
    render(el, fresh);
  }

  function render(el, animate) {
    const st = el._chart, { points, opts } = st, n = points.length;
    const w = (st.width = st.box.clientWidth), h = opts.height || 220;
    if (!w || !n) return;
    const lines = opts.type === "line", axes = opts.axes !== false;
    const shown = (opts.series || [opts.name]).map((_, k) => k).filter((k) => !opts.hidden?.has(k));
    const all = points.flatMap((p) => (lines ? shown.map((k) => valuesOf(p, opts)[k]) : [p.value])).filter((v) => v != null);
    if (opts.average) all.push(opts.average);
    let hi = Math.max(...all, 0), lo = 0;
    if (lines && opts.zoom && all.length) {
      hi = Math.max(...all); lo = Math.min(...all);
      const span = Math.max(hi - lo, opts.minSpan || hi * 0.01), mid = (hi + lo) / 2;
      lo = Math.max(0, mid - span * 0.6); hi = mid + span * 0.6;
    }
    const ys = scale(lo, hi, axes ? 4 : 2, opts.whole), top = ys[ys.length - 1];
    const floor = axes ? ys[0] : lo, ceil = axes ? top : hi || 1;
    const label = opts.tick || ((v) => compact(v, top));
    const left = axes ? 14 + Math.max(...ys.map((v) => label(v).length)) * 6.6 : 6;
    const right = axes ? 12 : 8, up = opts.average ? 20 : 12, down = axes ? 24 : 6;
    const iw = w - left - right, ih = h - up - down;
    const y = (v) => up + ih - ((v - floor) / (ceil - floor)) * ih;
    const t0 = points[0].t, t1 = points[n - 1].t;
    const x = lines
      ? (opts.time && t1 > t0 ? (i) => left + ((points[i].t - t0) / (t1 - t0)) * iw : (i) => left + (n > 1 ? (i / (n - 1)) * iw : iw / 2))
      : (i) => left + ((i + 0.5) / n) * iw;
    Object.assign(st, { x, y, shown });

    const svg = node("svg", { width: w, height: h, viewBox: `0 0 ${w} ${h}`, "aria-hidden": "true", class: animate ? "enter" : "" });
    if (axes) for (const v of ys) {
      node("line", { class: v === 0 ? "grid base" : "grid", x1: left, x2: w - right, y1: y(v), y2: y(v) }, svg);
      node("text", { class: "tick", x: left - 8, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = label(v);
    }
    st.marks = []; st.dots = [];
    if (lines) {
      const wash = shown.length === 1;
      for (const k of shown) {
        // A missing reading breaks the line; it is never bridged with a guess.
        const runs = [];
        let run = null;
        points.forEach((p, i) => { const v = valuesOf(p, opts)[k]; if (v == null) run = null; else { if (!run) runs.push((run = [])); run.push([x(i), y(v)]); } });
        const path = (r) => "M" + r.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L");
        if (wash) {
          const id = `${st.id}-wash`, g = node("linearGradient", { id, x1: 0, x2: 0, y1: 0, y2: 1 }, node("defs", {}, svg));
          node("stop", { offset: 0, class: "wash-top s" + k }, g); node("stop", { offset: 1, class: "wash-end s" + k }, g);
          for (const r of runs) if (r.length > 1) node("path", { class: "area", fill: `url(#${id})`, d: `${path(r)}L${r[r.length - 1][0]},${up + ih}L${r[0][0]},${up + ih}Z` }, svg);
        }
        for (const r of runs) node("path", { class: "line s" + k, pathLength: 1, d: r.length > 1 ? path(r) : path([r[0], [r[0][0] + 0.1, r[0][1]]]) }, svg);
        const last = runs.length && runs[runs.length - 1];
        if (last && valuesOf(points[n - 1], opts)[k] != null) node("circle", { class: "end s" + k, cx: last[last.length - 1][0], cy: last[last.length - 1][1], r: 4 }, svg);
      }
    } else {
      const bw = Math.max(1, Math.min(24, iw / n - 2));
      points.forEach((p, i) => {
        const g = node("g", { class: "stack" + (p.partial ? " partial" : "") }, svg), x0 = x(i) - bw / 2;
        // An empty period keeps a faint foot on the axis, so "none" doesn't look like "missing".
        if (!p.value) node("rect", { class: "none", x: x0, y: y(0) - 2, width: bw, height: 2 }, g);
        let base = y(0);
        const parts = valuesOf(p, opts).map((v, k) => [v, k]).filter(([v]) => v > 0);
        parts.forEach(([v, k], at) => {
          const bh = Math.max(3, y(0) - y(v)), y0 = base - bh, end = at === parts.length - 1, r = end ? Math.min(4, bw / 2, bh) : 0;
          const foot = at ? base - 2 : base; // a 2px gap between the parts
          node("path", { class: "col s" + k, d: `M${x0},${foot}V${y0 + r}Q${x0},${y0} ${x0 + r},${y0}H${x0 + bw - r}Q${x0 + bw},${y0} ${x0 + bw},${y0 + r}V${foot}Z` }, g);
          base = y0;
        });
        st.marks.push(g);
      });
    }
    if (opts.average) {
      node("line", { class: "avg", x1: left, x2: w - right, y1: y(opts.average), y2: y(opts.average) }, svg);
      node("text", { class: "avg-label", x: w - right, y: up - 8, "text-anchor": "end" }, svg).textContent = opts.averageLabel;
    }
    if (axes) {
      const spots = [];
      if (lines && opts.time && t1 > t0) for (const [t, s] of timeTicks(t0, t1, Math.max(2, iw / 74))) spots.push([left + ((t - t0) / (t1 - t0)) * iw, s]);
      else {
        // As many labels as fit side by side, always including the newest.
        const widest = Math.max(...points.map((p) => p.axis.length)) * 6.6 + 16;
        const every = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(iw / widest))));
        for (let i = n - 1; i >= 0; i -= every) spots.push([x(i), points[i].axis]);
      }
      for (const [at, s] of spots) {
        const half = s.length * 3.3 + 1;
        node("text", { class: "tick", x: Math.min(w - half, Math.max(half, at)), y: h - 6, "text-anchor": "middle" }, svg).textContent = s;
      }
    }
    if (lines) {
      st.cross = node("line", { class: "cross", y1: up, y2: up + ih, visibility: "hidden" }, svg);
      st.dots = shown.map((k) => [k, node("circle", { class: "pt s" + k, r: 5, visibility: "hidden" }, svg)]);
    }
    st.box.replaceChildren(svg);
    st.box.setAttribute("aria-label", `${opts.name}. ${n} points. Use the arrow keys to read each one.`);
    if (st.active != null) activate(el, Math.min(st.active, n - 1));
  }

  function activate(el, i) {
    const st = el._chart, { points, opts } = st, p = i == null ? null : points[i];
    st.active = p ? i : null;
    if (!st.x) return;
    st.marks.forEach((m, k) => m.classList.toggle("on", k === i));
    const lines = opts.type === "line", values = p && valuesOf(p, opts);
    if (lines) {
      st.cross.setAttribute("visibility", p ? "visible" : "hidden");
      for (const [k, dot] of st.dots) {
        const on = p && values[k] != null;
        dot.setAttribute("visibility", on ? "visible" : "hidden");
        if (on) { dot.setAttribute("cx", st.x(i)); dot.setAttribute("cy", st.y(values[k])); }
      }
    }
    st.tip.hidden = !p;
    if (!p) return;
    const px = st.x(i);
    if (lines) { st.cross.setAttribute("x1", px); st.cross.setAttribute("x2", px); }
    st.tip.replaceChildren();
    if (!(lines && opts.series)) html("b", "", opts.format(p.value), st.tip);
    if (opts.series) for (const k of st.shown) {
      const row = html("span", "part", null, st.tip);
      html("i", "key s" + k, null, row); html("em", "", values[k] == null ? "—" : opts.format(values[k]), row); row.append(" " + opts.series[k]);
    }
    html("span", "", p.label, st.tip);
    if (p.note) html("span", "", p.note, st.tip);
    // Beside the pointer for lines, so it never covers the point being read; above the column otherwise.
    const tw = st.tip.offsetWidth, th = st.tip.offsetHeight;
    const side = px + 14 + tw <= st.width ? px + 14 : px - 14 - tw;
    const py = lines ? 0 : st.y(p.value);
    st.tip.style.left = Math.max(0, Math.min(st.width - tw, lines ? side : px - tw / 2)) + "px";
    st.tip.style.top = (lines ? 14 : Math.max(-34, py - th - 10)) + "px";
  }

  function table(el, points, opts) {
    el.replaceChildren();
    const t = html("table", "", null, el), head = html("tr", "", null, html("thead", "", null, t));
    html("th", "", "Time", head);
    for (const s of opts.series || [opts.name]) html("th", "num", s, head);
    const body = html("tbody", "", null, t);
    for (const p of [...points].reverse()) {
      const tr = html("tr", "", null, body);
      html("td", "", p.label + (p.partial ? " (so far)" : ""), tr);
      for (const v of valuesOf(p, opts)) html("td", "num", v == null ? "—" : opts.format(v), tr);
    }
  }
  return { draw, table, day, clock };
})();
