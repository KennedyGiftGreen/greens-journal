/* Greens Journal — Loss guardrails
   - Set a max loss per trade, a daily loss limit and (optionally) max trades per day.
     Saved to your account, so every device and the desktop app share them.
   - Today banner on the Calendar: amber when you're close, red when a limit is hit.
   - Calendar days that broke a limit get a red "LIMIT" badge.
   - The trade form warns you while you type a loss bigger than your max.
   - The settings panel shows what limit-breaking days have cost you so far.
   Read-only for trades: it never changes your trade data. */
(() => {
  const client = () => window.greensJournalSupabase;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const CACHE = "greens-journal-limits";
  const DISMISS = "greens-journal-limits-cta-dismissed";
  let limits = readCache();
  let trades = [];
  let loading = false, lastLoad = 0, modalOpen = false;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = false) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
    return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s;
  };
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const has = () => !!(limits && (limits.perTrade > 0 || limits.daily > 0 || limits.maxTrades > 0));

  function readCache() { try { return JSON.parse(localStorage.getItem(CACHE) || "null"); } catch { return null; } }
  function writeCache(v) { try { localStorage.setItem(CACHE, JSON.stringify(v)); } catch { /* ignore */ } }

  async function load(force = false) {
    if (!client() || loading) return;
    if (!force && Date.now() - lastLoad < 20000) return;
    loading = true;
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) return;
      const meta = sess.session.user?.user_metadata?.gj_limits;
      if (meta) { limits = meta; writeCache(meta); }
      const { data, error } = await client().from("trades").select("trade_date,pnl,fees,symbol").order("trade_date").limit(10000);
      if (error) throw error;
      trades = data || [];
    } catch (e) { console.warn("Guardrails:", e); }
    finally { lastLoad = Date.now(); loading = false; renderAll(); }
  }

  async function saveLimits(next) {
    limits = next;
    writeCache(next);
    renderAll();
    const { error } = await client().auth.updateUser({ data: { gj_limits: next } });
    if (error) throw error;
  }

  /* ---------- Analysis ---------- */
  function byDay() {
    const m = new Map();
    for (const t of trades) {
      const d = m.get(t.trade_date) || { date: t.trade_date, pnl: 0, count: 0, worst: 0 };
      const n = net(t);
      d.pnl += n; d.count++; d.worst = Math.min(d.worst, n);
      m.set(t.trade_date, d);
    }
    return m;
  }
  function breaches(d) {
    if (!has() || !d) return [];
    const out = [];
    if (limits.daily > 0 && d.pnl <= -limits.daily) out.push("daily");
    if (limits.perTrade > 0 && d.worst <= -limits.perTrade) out.push("trade");
    if (limits.maxTrades > 0 && d.count > limits.maxTrades) out.push("count");
    return out;
  }
  function costSummary() {
    const days = [...byDay().values()];
    const bad = days.filter((d) => breaches(d).length);
    const badPnl = bad.reduce((s, d) => s + d.pnl, 0);
    const total = days.reduce((s, d) => s + d.pnl, 0);
    return { bad: bad.length, days: days.length, badPnl, rest: total - badPnl, total };
  }

  /* ---------- Today banner (Calendar) ---------- */
  function bannerHtml() {
    if (!has()) {
      try { if (localStorage.getItem(DISMISS)) return ""; } catch { /* ignore */ }
      return `<div class="gj-guard gj-guard-cta"><span class="gj-guard-icon">🛡</span><div><strong>Set your loss limits</strong><small>Get warned before one bad day wipes out a good week.</small></div><button type="button" data-guard="open">Set limits</button><button type="button" class="gj-guard-x" data-guard="dismiss" aria-label="Dismiss">×</button></div>`;
    }
    const d = byDay().get(todayIso()) || { pnl: 0, count: 0, worst: 0 };
    const hit = breaches(d);
    const parts = [];
    if (limits.daily > 0) parts.push(`Day ${money(d.pnl, true)} of −${money(limits.daily)} limit`);
    if (limits.maxTrades > 0) parts.push(`${d.count}/${limits.maxTrades} trades`);
    if (limits.perTrade > 0) parts.push(`Max loss per trade ${money(limits.perTrade)}`);
    const usage = limits.daily > 0 ? Math.max(0, -d.pnl) / limits.daily : 0;
    if (hit.length) {
      const why = hit.includes("daily") ? "Daily loss limit hit" : hit.includes("trade") ? "A trade went past your max loss" : "Trade limit reached";
      return `<div class="gj-guard gj-guard-stop" role="alert"><span class="gj-guard-icon">⛔</span><div><strong>${why}. Stop trading for today.</strong><small>${esc(parts.join(" · "))}</small></div><button type="button" data-guard="open">Limits</button></div>`;
    }
    const near = usage >= 0.75 || (limits.maxTrades > 0 && d.count >= limits.maxTrades);
    if (near) return `<div class="gj-guard gj-guard-warn" role="status"><span class="gj-guard-icon">⚠</span><div><strong>Close to your limit. Only take A+ setups or stop here.</strong><small>${esc(parts.join(" · "))}</small></div><button type="button" data-guard="open">Limits</button></div>`;
    return `<div class="gj-guard gj-guard-ok"><span class="gj-guard-icon">🛡</span><div><strong>Guardrails on</strong><small>${esc(parts.join(" · "))}</small></div><div class="gj-guard-meter" title="Daily limit used"><i style="width:${Math.min(100, usage * 100).toFixed(0)}%"></i></div><button type="button" data-guard="open">Edit</button></div>`;
  }

  function renderBanner() {
    const ws = document.querySelector(".workspace");
    const onCalendar = !!ws?.querySelector(":scope > .calendar-layout");
    let el = ws?.querySelector(":scope > .gj-guard-wrap");
    if (!ws || !onCalendar || !client()) { el?.remove(); return; }
    const html = bannerHtml();
    if (!html) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("section");
      el.className = "gj-guard-wrap";
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-guard]");
        if (!b) return;
        if (b.dataset.guard === "open") openSettings();
        if (b.dataset.guard === "dismiss") { try { localStorage.setItem(DISMISS, "1"); } catch { /* ignore */ } renderAll(); }
      });
    }
    const anchor = ws.querySelector(":scope > .account-pulse") || ws.querySelector(":scope > .metrics-grid");
    if (anchor && el.nextElementSibling !== anchor) ws.insertBefore(el, anchor);
    if (el._sig !== html) { el.innerHTML = html; el._sig = html; }
  }

  /* ---------- Calendar badges ---------- */
  function shownMonth() {
    const h = document.querySelector(".calendar-toolbar h2")?.textContent?.trim() || "";
    const [name, year] = h.split(" ");
    const m = MONTHS.indexOf(name);
    return m < 0 ? null : { y: Number(year), m };
  }
  function renderBadges() {
    const cur = shownMonth();
    const cells = document.querySelectorAll(".day-cell");
    if (!cur || !cells.length) return;
    const days = byDay();
    cells.forEach((cell) => {
      let flag = false, title = "";
      if (!cell.classList.contains("outside") && has()) {
        const n = Number(cell.querySelector("span")?.textContent);
        const iso = `${cur.y}-${String(cur.m + 1).padStart(2, "0")}-${String(n).padStart(2, "0")}`;
        const b = breaches(days.get(iso));
        if (b.length) {
          flag = true;
          title = b.map((x) => (x === "daily" ? "Daily loss limit broken" : x === "trade" ? "Trade over max loss" : "Too many trades")).join(" · ");
        }
      }
      cell.classList.toggle("gj-limit-day", flag);
      let badge = cell.querySelector(":scope > .gj-limit-badge");
      if (flag && !badge) { badge = document.createElement("em"); badge.className = "gj-limit-badge"; badge.textContent = "LIMIT"; cell.appendChild(badge); }
      if (badge) { if (!flag) badge.remove(); else badge.title = title; }
    });
  }

  /* ---------- Trade form warning ---------- */
  function renderFormWarning() {
    const field = document.querySelector(".trade-modal .pnl-field") || [...document.querySelectorAll(".trade-modal label")].find((l) => /^Gross P&L/i.test((l.firstChild?.textContent || "").trim()));
    if (!field) return;
    const input = field.querySelector("input");
    if (!input) return;
    if (!input.dataset.guardBound) {
      input.dataset.guardBound = "true";
      const update = () => {
        let note = field.parentElement.querySelector(":scope > .gj-form-guard");
        const v = parseFloat(input.value);
        const max = limits?.perTrade > 0 ? limits.perTrade : 0;
        const over = max && v < 0 && Math.abs(v) > max;
        const dateVal = document.querySelector('.trade-modal input[type="date"]')?.value;
        const day = dateVal ? byDay().get(dateVal) : null;
        const dayAfter = (day?.pnl || 0) + (v < 0 ? v : 0);
        const dailyOver = limits?.daily > 0 && v < 0 && dayAfter <= -limits.daily;
        if (!over && !dailyOver) { note?.remove(); return; }
        if (!note) { note = document.createElement("p"); note.className = "gj-form-guard"; field.parentElement.appendChild(note); }
        note.textContent = over
          ? `⚠ This loss is bigger than your ${money(max)} max loss per trade. It will be flagged on the calendar.`
          : `⚠ This puts the day at ${money(dayAfter)}, past your −${money(limits.daily)} daily limit.`;
      };
      ["input", "change", "blur"].forEach((ev) => input.addEventListener(ev, () => setTimeout(update, 0)));
    }
  }

  /* ---------- Settings panel ---------- */
  function openSettings() {
    document.querySelector(".gj-guard-modal")?.remove();
    const s = costSummary();
    const l = limits || {};
    const wrap = document.createElement("div");
    wrap.className = "gj-guard-modal";
    wrap.innerHTML = `
      <div class="gj-guard-dialog" role="dialog" aria-modal="true" aria-labelledby="gj-guard-title">
        <header><div><p>RISK GUARDRAILS</p><h2 id="gj-guard-title">Loss limits</h2></div><button type="button" class="gj-guard-close" aria-label="Close">×</button></header>
        <div class="gj-guard-body">
          <p class="gj-guard-intro">Pick limits you'll actually respect. The journal warns you when you get close, flags the day when you go past, and shows what those days cost you.</p>
          <div class="gj-guard-fields">
            <label>Max loss per trade<span class="gj-guard-input"><i>$</i><input type="number" inputmode="decimal" min="0" step="1" name="perTrade" placeholder="e.g. 50" value="${l.perTrade || ""}"></span><small>One trade shouldn't lose more than this.</small></label>
            <label>Daily loss limit<span class="gj-guard-input"><i>$</i><input type="number" inputmode="decimal" min="0" step="1" name="daily" placeholder="e.g. 100" value="${l.daily || ""}"></span><small>Stop for the day when you're down this much.</small></label>
            <label>Max trades per day<span class="gj-guard-input"><i>#</i><input type="number" inputmode="numeric" min="0" step="1" name="maxTrades" placeholder="Optional" value="${l.maxTrades || ""}"></span><small>Helps stop overtrading. Leave blank for no limit.</small></label>
          </div>
          <div class="gj-guard-cost" data-cost></div>
        </div>
        <footer><span class="gj-guard-status" aria-live="polite"></span><button type="button" class="gj-guard-clear">Turn off</button><button type="button" class="gj-guard-save">Save limits</button></footer>
      </div>`;
    document.body.appendChild(wrap);
    const read = () => {
      const f = (n) => Math.max(0, parseFloat(wrap.querySelector(`[name=${n}]`).value) || 0);
      return { perTrade: f("perTrade"), daily: f("daily"), maxTrades: Math.round(f("maxTrades")) };
    };
    const preview = () => {
      const prev = limits; limits = read();
      const c = costSummary(); limits = prev;
      const box = wrap.querySelector("[data-cost]");
      const any = read().perTrade || read().daily || read().maxTrades;
      box.innerHTML = !any ? `<span>Enter a limit to see how many of your past days would have broken it.</span>`
        : c.bad === 0 ? `<strong class="up">None of your ${c.days} trading days would have broken these limits.</strong>`
        : `<strong>${c.bad} of your ${c.days} trading days broke these limits.</strong><span>Those days: <b class="down">${esc(money(c.badPnl, true))}</b> · All other days: <b class="${c.rest >= 0 ? "up" : "down"}">${esc(money(c.rest, true))}</b></span>`;
    };
    wrap.querySelectorAll("input").forEach((i) => i.addEventListener("input", preview));
    preview();
    const close = () => wrap.remove();
    wrap.addEventListener("click", (e) => { if (e.target === wrap) close(); });
    wrap.querySelector(".gj-guard-close").addEventListener("click", close);
    document.addEventListener("keydown", function esc(e) { if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); } });
    const status = wrap.querySelector(".gj-guard-status");
    const save = async (v) => {
      status.textContent = "Saving…";
      try { await saveLimits(v); status.textContent = "Saved ✓"; setTimeout(close, 600); }
      catch (e) { status.textContent = `Saved on this device only (${e.message || "sync failed"})`; }
    };
    wrap.querySelector(".gj-guard-save").addEventListener("click", () => save(read()));
    wrap.querySelector(".gj-guard-clear").addEventListener("click", () => save({ perTrade: 0, daily: 0, maxTrades: 0 }));
    wrap.querySelector("input").focus();
  }
  window.greensJournalOpenLimits = openSettings;

  /* ---------- Settings button in the Account pulse ---------- */
  function renderPulseButton() {
    const head = document.querySelector(".account-pulse .pulse-head");
    if (!head) return;
    const label = has() ? "🛡 Limits" : "🛡 Set loss limits";
    const existing = head.querySelector(".gj-guard-pulse-btn");
    if (existing) { if (existing.textContent !== label) existing.textContent = label; return; }
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pulse-jump gj-guard-pulse-btn";
    b.textContent = label;
    b.addEventListener("click", openSettings);
    head.appendChild(b);
  }

  function renderAll() { renderBanner(); renderBadges(); renderFormWarning(); renderPulseButton(); }

  let queued = false;
  function sync() {
    const open = !!document.querySelector(".trade-modal");
    if (modalOpen && !open) setTimeout(() => load(true), 700);
    modalOpen = open;
    if (!trades.length) load();
    renderAll();
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".gj-guard-wrap, .gj-guard-modal"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("gj:trades-changed", () => load(true));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  setInterval(() => { if (!document.hidden) renderBanner(); }, 60000); // roll over at midnight
  sync();
})();
