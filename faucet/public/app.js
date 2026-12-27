"use strict";
(async () => {
  const $ = (id) => document.getElementById(id);
  const result = $("result");
  const show = (text, ok) => { result.textContent = text; result.className = ok ? "ok" : "err"; };
  let cfg;
  try {
    cfg = await (await fetch("/config")).json();
  } catch {
    show("The faucet is not reachable right now.", false);
    return;
  }
  $("amount").textContent = String(Number(cfg.amount));
  $("limits").textContent = `One claim per address every ${cfg.windowHours} hours. Faucet address: ${cfg.faucetAddress}`;

  let widgetId = null;
  if (cfg.turnstileSitekey) {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.onload = () => { widgetId = window.turnstile.render("#turnstile", { sitekey: cfg.turnstileSitekey }); };
    document.head.appendChild(s);
  }

  $("form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const address = $("address").value.trim();
    if (!address) return show("Enter an address first.", false);
    const body = { address };
    if (cfg.turnstileSitekey) {
      body.turnstile = window.turnstile ? window.turnstile.getResponse(widgetId) : "";
      if (!body.turnstile) return show("Please complete the check above first.", false);
    }
    $("submit").disabled = true;
    show("Sending…", true);
    try {
      const r = await fetch("/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const j = await r.json();
      if (r.ok) show(`Sent ${Number(j.amount)} test LUXE to ${j.to}. Transaction: ${j.tx}`, true);
      else show(j.error || "Something went wrong.", false);
    } catch {
      show("Network error, try again.", false);
    } finally {
      $("submit").disabled = false;
      if (widgetId !== null && window.turnstile) window.turnstile.reset(widgetId);
    }
  });
})();
