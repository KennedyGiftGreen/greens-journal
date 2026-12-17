/* Greens Journal — Chart viewer (shared)
   One full-screen chart viewer for the whole journal:
   - Weekly review: all charts of the week
   - Calendar: click any chart in the Selected day panel to see all of that day's charts
     (daily analysis + every trade), with arrows, ← → keys, a filmstrip and "Open full size"
   - The day's Daily analysis card on the calendar also gets chart thumbnails
   Charts stay private: they're shown with secure links that expire after an hour. */
(() => {
  const client = () => window.greensJournalSupabase;
  const signed = new Map(); // "bucket|path" -> { url, exp }
  const dayCache = new Map(); // date -> { at, list }
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v) => { const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" }); return v < -0.004 ? `−${s}` : v > 0.004 ? `+${s}` : s; };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const shortDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

  /* ---------- secure links ---------- */
  async function sign(items) {
    const now = Date.now();
    const need = new Map();
    for (const it of items) {
      if (it.url) continue;
      const hit = signed.get(`${it.bucket}|${it.path}`);
      if (hit && hit.exp > now) { it.url = hit.url; continue; }
      if (!need.has(it.bucket)) need.set(it.bucket, new Set());
      need.get(it.bucket).add(it.path);
    }
    for (const [bucket, paths] of need) {
      const list = [...paths];
      for (let i = 0; i < list.length; i += 100) {
        const { data } = await client().storage.from(bucket).createSignedUrls(list.slice(i, i + 100), 3600);
        (data || []).forEach((d) => { if (d.signedUrl) signed.set(`${bucket}|${d.path}`, { url: d.signedUrl, exp: now + 55 * 60000 }); });
      }
    }
    items.forEach((it) => { if (!it.url) it.url = signed.get(`${it.bucket}|${it.path}`)?.url || ""; });
    return items;
  }
  async function hydrate(root) {
    const imgs = [...root.querySelectorAll("img[data-path]:not([src])")];
    if (!imgs.length) return;
    const items = imgs.map((img) => ({ bucket: img.dataset.bucket, path: img.dataset.path, img }));
    await sign(items);
    items.forEach((it) => { if (it.url) it.img.src = it.url; else it.img.closest(".wr-shot")?.classList.add("missing"); });
  }

  /* ---------- the viewer ---------- */
  function open(list, index = 0) {
    if (!list?.length) return;
    const items = list.map((x) => ({ ...x }));
    let i = Math.max(0, Math.min(index, items.length - 1));
    document.querySelector(".wr-lightbox")?.remove();
    const box = document.createElement("div");
    box.className = "wr-lightbox";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", "Chart viewer");
    const show = async () => {
      const c = items[i];
      box.innerHTML = `<div class="wr-lb-top"><div><em class="${c.kind === "Trade" ? "k-trade" : "k-an"}">${esc(c.kind)}</em><strong>${esc(shortDate(c.date))} · <span class="${c.tone || ""}">${esc(c.label)}</span></strong><small>${esc(c.sub || "")}${c.file ? ` · ${esc(c.file)}` : ""}</small></div>
          <div class="wr-lb-actions"><span>${i + 1} / ${items.length}</span><a class="wr-lb-open" target="_blank" rel="noopener">Open full size ↗</a><button type="button" class="wr-lb-close" aria-label="Close">×</button></div></div>
        <div class="wr-lb-stage">${items.length > 1 ? `<button type="button" class="wr-lb-nav prev" aria-label="Previous chart">‹</button>` : ""}<img alt="${esc(`${c.kind} chart, ${shortDate(c.date)}`)}">${items.length > 1 ? `<button type="button" class="wr-lb-nav next" aria-label="Next chart">›</button>` : ""}</div>
        <div class="wr-lb-strip">${items.map((x, j) => `<button type="button" data-j="${j}" class="${j === i ? "on" : ""}" aria-label="Chart ${j + 1}"><img alt=""></button>`).join("")}</div>`;
      await sign(items);
      const main = box.querySelector(".wr-lb-stage img");
      main.src = items[i].url;
      box.querySelector(".wr-lb-open").href = items[i].url || "#";
      box.querySelectorAll(".wr-lb-strip img").forEach((im, j) => { im.src = items[j].url; });
      box.querySelector(".wr-lb-strip .on")?.scrollIntoView({ block: "nearest", inline: "center" });
    };
    const go = (d) => { i = (i + d + items.length) % items.length; show(); };
    const close = () => { box.remove(); document.removeEventListener("keydown", onKey, true); };
    const onKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); close(); }
      else if (e.key === "ArrowRight") { e.preventDefault(); go(1); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    };
    box.addEventListener("click", (e) => {
      if (e.target.closest(".wr-lb-close") || e.target === box || e.target.classList.contains("wr-lb-stage")) close();
      else if (e.target.closest(".wr-lb-nav.prev")) go(-1);
      else if (e.target.closest(".wr-lb-nav.next")) go(1);
      else { const j = e.target.closest("[data-j]"); if (j) { i = Number(j.dataset.j); show(); } }
    });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(box);
    show();
  }

  /* ---------- a day's charts (analysis + trades) ---------- */
  async function dayCharts(date, force = false) {
    const hit = dayCache.get(date);
    if (!force && hit && Date.now() - hit.at < 60000) return hit.list;
    const [tr, an] = await Promise.all([
      client().from("trades").select("id,symbol,pnl,fees,setup,session").eq("trade_date", date).order("id"),
      client().from("daily_analyses").select("id,title,market_bias").eq("analysis_date", date).order("id"),
    ]);
    const trades = tr.data || [], analyses = an.data || [];
    const [tc, ac] = await Promise.all([
      trades.length ? client().from("trade_charts").select("id,trade_id,storage_path,file_name,created_at").in("trade_id", trades.map((t) => t.id)).order("created_at") : { data: [] },
      analyses.length ? client().from("analysis_charts").select("id,analysis_id,storage_path,file_name,created_at").in("analysis_id", analyses.map((a) => a.id)).order("created_at") : { data: [] },
    ]);
    const tById = new Map(trades.map((t) => [String(t.id), t])), aById = new Map(analyses.map((a) => [String(a.id), a]));
    const list = [
      ...(ac.data || []).map((c) => { const a = aById.get(String(c.analysis_id)) || {}; return { date, kind: "Analysis", bucket: "analysis-charts", path: c.storage_path, file: c.file_name || "", label: a.title || "Daily analysis", sub: a.market_bias ? `Bias: ${a.market_bias}` : "", tone: "" }; }),
      ...(tc.data || []).map((c) => { const t = tById.get(String(c.trade_id)) || {}; const n = net(t); return { date, kind: "Trade", bucket: "trade-charts", path: c.storage_path, file: c.file_name || "", label: `${t.symbol || "Trade"} ${money(n)}`, sub: [t.setup, t.session].filter(Boolean).join(" · "), tone: n > 0 ? "up" : n < 0 ? "down" : "" }; }),
    ].filter((x) => x.path);
    dayCache.set(date, { at: Date.now(), list });
    return list;
  }
  const selectedDate = () => document.querySelector(".day-cell.selected")?.dataset.analysisDate || document.querySelector(".calendar-analysis-card")?.dataset.analysisDate || "";
  function pathFromUrl(src) {
    try { const m = new URL(src).pathname.match(/\/object\/(?:sign|public)\/([^/]+)\/(.+)$/); return m ? { bucket: m[1], path: decodeURIComponent(m[2]) } : null; } catch { return null; }
  }

  // Calendar: open trade charts in the shared viewer (instead of the old pop-up)
  document.addEventListener("click", async (e) => {
    const btn = e.target.closest?.(".day-panel .chart-strip button, .day-panel .chart-preview");
    if (!btn || !client()) return;
    const date = selectedDate();
    if (!date) return;
    e.preventDefault();
    e.stopPropagation();
    const clicked = pathFromUrl(btn.querySelector("img")?.src || "");
    const list = await dayCharts(date);
    const idx = clicked ? list.findIndex((x) => x.path === clicked.path) : 0;
    if (clicked) signed.set(`${clicked.bucket}|${clicked.path}`, { url: btn.querySelector("img").src, exp: Date.now() + 30 * 60000 });
    open(list.length ? list : [], Math.max(0, idx));
  }, true);

  // Calendar: chart thumbnails on the day's Daily analysis card
  let thumbsBusy = false;
  async function analysisThumbs() {
    const card = document.querySelector(".day-panel .calendar-analysis-card");
    if (!card || thumbsBusy || !client()) return;
    const date = card.dataset.analysisDate || selectedDate();
    if (!date || card.dataset.gjThumbs === date) return;
    thumbsBusy = true;
    try {
      card.dataset.gjThumbs = date;
      const list = await dayCharts(date);
      const an = list.map((x, i) => ({ ...x, i })).filter((x) => x.kind === "Analysis");
      card.querySelector(".gj-an-thumbs")?.remove();
      if (!an.length || !card.isConnected) return;
      const strip = document.createElement("div");
      strip.className = "gj-an-thumbs";
      strip.innerHTML = an.slice(0, 6).map((x) => `<button type="button" class="wr-shot" data-i="${x.i}" title="Open chart"><img data-bucket="${esc(x.bucket)}" data-path="${esc(x.path)}" alt="Analysis chart" loading="lazy"></button>`).join("") + (an.length > 6 ? `<button type="button" class="wr-shot gj-more" data-i="${an[6].i}">+${an.length - 6}</button>` : "");
      strip.addEventListener("click", async (e) => {
        const b = e.target.closest("[data-i]");
        if (!b) return;
        e.stopPropagation();
        open(await dayCharts(date), Number(b.dataset.i));
      });
      const btn = card.querySelector(":scope > button");
      card.insertBefore(strip, btn || null);
      hydrate(strip);
    } catch (err) {
      console.warn("Chart viewer:", err);
    } finally { thumbsBusy = false; }
  }

  const invalidate = () => { dayCache.clear(); document.querySelectorAll(".calendar-analysis-card").forEach((c) => delete c.dataset.gjThumbs); };
  window.addEventListener("gj:analyses-changed", invalidate);
  window.addEventListener("gj:trades-changed", invalidate);

  let queued = false;
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".wr-lightbox, .gj-an-thumbs"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; analysisThumbs(); });
  }).observe(document.documentElement, { childList: true, subtree: true });

  window.greensJournalChartViewer = { open, sign, hydrate, dayCharts };
})();
