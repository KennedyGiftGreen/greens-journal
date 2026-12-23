/* Greens Journal — Smart dashboard
   Adds an "Account pulse" summary above the calendar with the numbers that
   matter most: balance, all-time P&L, win rate, discipline, streak, best and
   worst day, and your last trade, with a one-click jump to the last month you
   traded. Read-only: it never changes your data. */
(() => {
  const client = () => window.greensJournalSupabase;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  let stats = null;
  let loading = false;
  let lastLoad = 0;
  let modalOpen = false;
  let allTrades = [];

  const money = (v, sign = true) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
    return v < 0 ? `-${s}` : sign && v > 0 ? `+${s}` : s;
  };
  const tone = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat");
  const shortDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  async function load(force = false) {
    if (!client() || loading) return;
    if (!force && Date.now() - lastLoad < (stats ? 20000 : 5000)) return;
    loading = true;
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { stats = null; return; }
      const [tr, snap] = await Promise.all([
        client().from("trades").select("trade_date,pnl,fees,rules_followed,r_multiple").order("trade_date", { ascending: true }).limit(10000),
        client().from("account_balance_snapshots").select("balance_date,balance").order("balance_date", { ascending: false }).limit(1),
      ]);
      if (tr.error) throw tr.error;
      allTrades = tr.data || [];
      stats = compute(allTrades, snap.data?.[0] || null);
    } catch (error) {
      console.warn("Smart dashboard:", error);
    } finally {
      lastLoad = Date.now();
      loading = false;
      render();
      upgradeAverageR();
    }
  }

  window.addEventListener("gj:balance-changed", () => { if (stats) render(); });
  function compute(trades, snapshot) {
    const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
    const days = new Map();
    let total = 0, wins = 0, losses = 0, ruled = 0, ruledKnown = 0;
    for (const t of trades) {
      const n = net(t);
      total += n;
      if (n > 0) wins++; else if (n < 0) losses++;
      if (t.rules_followed !== null && t.rules_followed !== undefined) { ruledKnown++; if (t.rules_followed) ruled++; }
      days.set(t.trade_date, (days.get(t.trade_date) || 0) + n);
    }
    const dayList = [...days.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    let best = null, worst = null;
    for (const [d, v] of dayList) {
      if (!best || v > best.v) best = { d, v };
      if (!worst || v < worst.v) worst = { d, v };
    }
    let streak = 0, streakType = "";
    for (let i = dayList.length - 1; i >= 0; i--) {
      const v = dayList[i][1];
      const type = v > 0 ? "W" : v < 0 ? "L" : "";
      if (!type) break;
      if (!streakType) streakType = type;
      if (type !== streakType) break;
      streak++;
    }
    const greenDays = dayList.filter(([, v]) => v > 0).length;
    const last = dayList.length ? dayList[dayList.length - 1][0] : null;
    return {
      count: trades.length, total, wins, losses,
      winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      discipline: ruledKnown ? (ruled / ruledKnown) * 100 : null,
      greenDays, tradingDays: dayList.length, best, worst, streak, streakType, last,
      daysSince: last ? Math.floor((Date.now() - new Date(`${last}T12:00:00`).getTime()) / 86400000) : null,
      balance: snapshot ? Number(snapshot.balance) : null, balanceDate: snapshot?.balance_date || null,
    };
  }

  function shownMonth() {
    const h = [...document.querySelectorAll(".calendar-toolbar h2, .analytics-toolbar h2, .log-toolbar h2")].map((e) => e.textContent.trim()).find((t) => /^[A-Z][a-z]+ \d{4}$/.test(t)) || "";
    const [name, year] = h.split(" ");
    const m = MONTHS.indexOf(name);
    return m < 0 ? null : { y: Number(year), m };
  }

  async function jumpTo(iso) {
    const target = { y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)) - 1 };
    const btns = document.querySelectorAll(".month-controls button");
    const prev = btns[0], next = btns[btns.length - 1];
    for (let guard = 0; guard < 120; guard++) {
      const cur = shownMonth();
      if (!cur) return;
      const diff = (target.y - cur.y) * 12 + (target.m - cur.m);
      if (diff === 0) break;
      (diff < 0 ? prev : next)?.click();
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    }
    const day = Number(iso.slice(8, 10));
    const cell = [...document.querySelectorAll(".day-cell:not(.outside)")].find((c) => Number(c.querySelector("span")?.textContent) === day);
    cell?.click();
    cell?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function html(s) {
    const cur = shownMonth();
    const lastMonthShown = s.last && cur && Number(s.last.slice(0, 4)) === cur.y && Number(s.last.slice(5, 7)) - 1 === cur.m;
    const since = s.daysSince === null ? "" : s.daysSince === 0 ? "Today" : s.daysSince === 1 ? "Yesterday" : `${s.daysSince} days ago`;
    const streakText = s.streak ? `${s.streak} ${s.streakType === "W" ? "green" : "red"} day${s.streak === 1 ? "" : "s"}` : "—";
    return `
      <div class="pulse-head">
        <div><p>ACCOUNT PULSE</p><h2>All-time overview</h2></div>
        ${s.last && !lastMonthShown ? `<button type="button" class="pulse-jump" data-jump="${esc(s.last)}">Jump to last trade · ${esc(shortDate(s.last))} →</button>` : ""}
      </div>
      <div class="pulse-grid">
        <div class="pulse-item pulse-hero">
          <span>Account balance</span>
          ${(() => {
            const b = window.greensJournalBalance?.get?.();
            if (!b) return `<strong>${s.balance === null ? "—" : esc(money(s.balance, false))}</strong><small>${s.balanceDate ? `As of ${esc(shortDate(s.balanceDate))}` : "Add a balance snapshot in Capital"}</small>`;
            const ok = b.snap && Math.abs(b.snap.balance - b.live) < 0.005;
            return `<strong>${esc(money(b.live, false))}</strong><small class="${ok ? "pulse-ok" : "pulse-warn"}">${ok ? `✓ Confirmed with broker ${esc(shortDate(b.snap.date))}` : b.snap ? `Live · last confirmed ${esc(shortDate(b.snap.date))}` : "Live · not confirmed yet"}</small>`;
          })()}
        </div>
        <div class="pulse-item">
          <span>All-time P&amp;L</span>
          <strong class="${tone(s.total)}">${esc(money(s.total))}</strong>
          <small>${s.count} trade${s.count === 1 ? "" : "s"} · ${s.tradingDays} days</small>
        </div>
        <div class="pulse-item">
          <span>Win rate</span>
          <strong>${s.winRate.toFixed(1)}%</strong>
          <div class="pulse-bar"><i style="width:${Math.min(100, s.winRate).toFixed(1)}%"></i></div>
          <small>${s.wins}W · ${s.losses}L · ${s.greenDays}/${s.tradingDays} green days</small>
        </div>
        <div class="pulse-item">
          <span>Discipline</span>
          <strong>${s.discipline === null ? "—" : `${Math.round(s.discipline)}%`}</strong>
          <div class="pulse-bar gold"><i style="width:${(s.discipline ?? 0).toFixed(1)}%"></i></div>
          <small>Trades with rules followed</small>
        </div>
        <div class="pulse-item">
          <span>Current streak</span>
          <strong class="${s.streakType === "W" ? "up" : s.streakType === "L" ? "down" : ""}">${esc(streakText)}</strong>
          <small>${s.best ? `Best ${esc(money(s.best.v))} · ${esc(shortDate(s.best.d))}` : "No trades yet"}</small>
          ${s.worst && s.worst.v < 0 ? `<small>Worst ${esc(money(s.worst.v))} · ${esc(shortDate(s.worst.d))}</small>` : ""}
        </div>
        <div class="pulse-item">
          <span>Last trade</span>
          <strong>${s.last ? esc(shortDate(s.last)) : "—"}</strong>
          <small>${esc(since || "Log your first trade")}</small>
        </div>
      </div>`;
  }

  function render() {
    const ws = document.querySelector(".workspace");
    const grid = ws?.querySelector(":scope > .metrics-grid");
    const isCalendar = !!ws?.querySelector(":scope > .calendar-layout");
    let el = ws?.querySelector(":scope > .account-pulse");
    if (!ws || !grid || !isCalendar || !stats || stats.count === 0) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("section");
      el.className = "account-pulse";
      el.setAttribute("aria-label", "Account pulse");
      el.addEventListener("click", (e) => {
        const b = e.target.closest("[data-jump]");
        if (b) jumpTo(b.dataset.jump);
      });
    }
    if (el.nextElementSibling !== grid) ws.insertBefore(el, grid);
    const next = html(stats);
    if (el._sig !== next) { el.innerHTML = next; el._sig = next; }
  }

  /* Replace "Average R" with Avg win vs avg loss (the journal works in dollars). */
  function upgradeAverageR() {
    const cards = [...document.querySelectorAll(".metric-card:not(.gj-winloss-card)")].filter((c) => c.querySelector(".metric-label span")?.textContent.trim() === "Average R");
    const cur = shownMonth();
    for (const card of cards) {
      let mine = card.nextElementSibling?.classList.contains("gj-winloss-card") ? card.nextElementSibling : null;
      if (!cur || !stats) { card.classList.remove("gj-hidden"); mine?.remove(); continue; }
      const prefix = `${cur.y}-${String(cur.m + 1).padStart(2, "0")}`;
      const month = allTrades.filter((t) => String(t.trade_date).startsWith(prefix));
      const nets = month.map((t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0));
      const w = nets.filter((n) => n > 0), l = nets.filter((n) => n < 0);
      const avgW = w.length ? w.reduce((a, b) => a + b, 0) / w.length : 0;
      const avgL = l.length ? Math.abs(l.reduce((a, b) => a + b, 0) / l.length) : 0;
      const ratio = avgW && avgL ? avgW / avgL : null;
      const value = ratio === null ? (w.length && !l.length ? "No losses" : "—") : `${ratio.toFixed(2)} : 1`;
      const cls = ratio === null ? "" : ratio >= 1 ? "positive" : "negative";
      const detail = month.length ? `Avg win ${money(avgW)} · Avg loss ${avgL ? money(-avgL) : "$0.00"}` : "No trades this month";
      const body = `<div class="metric-label"><span title="How big your average winning trade is compared with your average losing trade. Above 1 : 1 means your wins are bigger than your losses.">Avg win vs loss</span></div><strong class="${cls}">${esc(value)}</strong><small>${esc(detail)}</small>`;
      if (!mine) { mine = document.createElement("article"); mine.className = "metric-card gj-winloss-card"; card.after(mine); }
      if (mine._sig !== body) { mine.innerHTML = body; mine._sig = body; }
      card.classList.add("gj-hidden");
    }
  }

  let queued = false;
  function sync() {
    const open = !!document.querySelector(".trade-modal, .capital-modal, [role=dialog]");
    if (modalOpen && !open) setTimeout(() => load(true), 700); // a trade was probably saved
    modalOpen = open;
    if (!stats) load();
    render();
    upgradeAverageR();
    // Colour profitable week totals green (losing weeks are already red).
    document.querySelectorAll(".week-total:not(.negative)").forEach((w) => {
      w.classList.toggle("positive", (w.querySelector("strong")?.textContent || "").trim().startsWith("+"));
    });
  }
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  window.addEventListener("gj:trades-changed", () => load(true));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  window.addEventListener("focus", () => load());
  sync();
})();
