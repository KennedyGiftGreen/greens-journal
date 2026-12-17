/* Greens Journal — Checklist insights (Analytics page)
   Uses the ticks saved with each trade (trade_checklists) to show:
   - Trades where you followed every rule vs trades where you skipped one
   - For each rule: how often you skipped it and what those trades made or lost
   Read-only. */
(() => {
  const client = () => window.greensJournalSupabase;
  let data = null, loading = false, lastLoad = 0;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v) => { const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" }); return v < -0.004 ? `−${s}` : v > 0.004 ? `+${s}` : s; };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const tone = (v) => (v > 0.004 ? "up" : v < -0.004 ? "down" : "");

  async function load(force = false) {
    if (!client() || loading || (!force && Date.now() - lastLoad < 20000)) return;
    loading = true;
    try {
      const ck = await client().from("trade_checklists").select("trade_id,checks").limit(10000);
      if (ck.error) { data = { missing: true }; return; }
      const ids = (ck.data || []).map((c) => c.trade_id);
      const tr = ids.length ? await client().from("trades").select("id,pnl,fees,r_multiple").in("id", ids) : { data: [] };
      const byId = new Map((tr.data || []).map((t) => [String(t.id), t]));
      const rows = (ck.data || []).map((c) => ({ checks: c.checks || {}, t: byId.get(String(c.trade_id)) })).filter((r) => r.t);
      data = { rows };
    } catch (e) { console.warn("Checklist insights:", e); }
    finally { lastLoad = Date.now(); loading = false; render(); }
  }

  function group(list) {
    const n = list.length, p = list.reduce((a, r) => a + net(r.t), 0), w = list.filter((r) => net(r.t) > 0).length;
    const rs = list.map((r) => Number(r.t.r_multiple)).filter((x) => Number.isFinite(x) && x !== 0);
    return { n, p, avg: n ? p / n : 0, wr: n ? (w / n) * 100 : 0, avgR: rs.length ? rs.reduce((a, x) => a + x, 0) / rs.length : null };
  }

  function html() {
    if (data.missing) return `<div class="ci-head"><div><p>PRE-TRADE CHECKLIST</p><h2>Checklist insights</h2></div></div><p class="ci-empty">Turn on checklist tracking from the trade form (✅ Pre-trade checklist → “Show me how”) to see which rules make or cost you money.</p>`;
    const rows = data.rows;
    if (!rows.length) return `<div class="ci-head"><div><p>PRE-TRADE CHECKLIST</p><h2>Checklist insights</h2></div></div><p class="ci-empty">Tick the checklist when you log or edit trades. Insights appear here after your first few.</p>`;
    const full = rows.filter((r) => Object.values(r.checks).length && Object.values(r.checks).every(Boolean));
    const part = rows.filter((r) => !full.includes(r));
    const F = group(full), P = group(part);
    const rules = [...new Set(rows.flatMap((r) => Object.keys(r.checks)))];
    const per = rules.map((rule) => {
      const skipped = rows.filter((r) => rule in r.checks && !r.checks[rule]);
      const asked = rows.filter((r) => rule in r.checks).length;
      return { rule, skipped: skipped.length, asked, g: group(skipped) };
    }).sort((a, b) => a.g.p - b.g.p);
    const col = (title, g, cls) => `<div class="ci-col ${cls}"><span>${title}</span><strong class="${tone(g.p)}">${esc(money(g.p))}</strong>
      <dl><div><dt>Trades</dt><dd>${g.n}</dd></div><div><dt>Win rate</dt><dd>${g.n ? `${g.wr.toFixed(0)}%` : "—"}</dd></div><div><dt>Avg / trade</dt><dd class="${tone(g.avg)}">${g.n ? esc(money(g.avg)) : "—"}</dd></div><div><dt>Avg R</dt><dd>${g.avgR === null ? "—" : `${g.avgR.toFixed(2)}R`}</dd></div></dl></div>`;
    const maxLoss = Math.max(1, ...per.map((x) => Math.abs(x.g.p)));
    return `<div class="ci-head"><div><p>PRE-TRADE CHECKLIST</p><h2>Checklist insights</h2></div><small>${rows.length} trade${rows.length === 1 ? "" : "s"} with ticks</small></div>
      <div class="ci-compare">${col("✓ Every rule followed", F, "ok")}${col("✗ Skipped a rule", P, "bad")}</div>
      ${F.n && P.n ? `<p class="ci-verdict">${F.avg > P.avg ? `Following every rule is worth <b class="up">${esc(money(F.avg - P.avg))}</b> more per trade.` : `So far, trades with a skipped rule did better by ${esc(money(P.avg - F.avg))} per trade. Keep logging honestly; the sample is still small.`}</p>` : ""}
      <h4 class="ci-sub">Cost of skipping each rule</h4>
      <ul class="ci-rules">${per.map((x) => `<li><div><strong>${esc(x.rule)}</strong><small>Skipped ${x.skipped} of ${x.asked} trade${x.asked === 1 ? "" : "s"}${x.skipped ? ` · ${x.g.wr.toFixed(0)}% win rate` : ""}</small></div>
        <div class="ci-bar"><i class="${tone(x.g.p)}" style="width:${x.skipped ? Math.max(4, (Math.abs(x.g.p) / maxLoss) * 100).toFixed(0) : 0}%"></i></div>
        <b class="${tone(x.g.p)}">${x.skipped ? esc(money(x.g.p)) : "Never skipped"}</b></li>`).join("")}</ul>`;
  }

  function render() {
    const grid = document.querySelector(".analytics-grid");
    let card = grid?.querySelector(":scope > .gj-checklist-card");
    if (!grid) return;
    if (!data) { load(); return; }
    if (!card) {
      card = document.createElement("article");
      card.className = "analytics-card gj-checklist-card";
      const after = [...grid.children].find((c) => /Rules versus results/i.test(c.textContent || ""));
      grid.insertBefore(card, after ? after.nextSibling : null);
    }
    const h = html();
    if (card._sig !== h) { card.innerHTML = h; card._sig = h; }
  }

  window.addEventListener("gj:checklists-changed", () => load(true));
  window.addEventListener("gj:trades-changed", () => load(true));
  let queued = false;
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".gj-checklist-card"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; if (document.querySelector(".analytics-grid")) { load(); render(); } });
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
