/* Greens Journal — Account equity chart (Analytics page)
   Replaces "All-time account growth" (a compounded % that swings wildly on a
   small account) with a dollar chart that reconciles with your real balance:
   - Balance over time on a real date axis (deposits shown as steps)
   - "Money deposited" dashed line; red where you're below it, green above
   - Deposit markers, and your recorded balance snapshots checked against it
   - Daily P&L bars underneath, on the same timeline
   - Hover for the details of any day; ranges All / 6M / 3M / 1M
   Read-only: it never changes your data. */
(() => {
  const client = () => window.greensJournalSupabase;
  const RANGES = [["all", "All"], ["180", "6M"], ["90", "3M"], ["30", "1M"]];
  let data = null;
  let loading = false;
  let lastLoad = 0;
  let range = "all";
  let modalOpen = false;
  let ro = null;

  const DAY = 86400000;
  const toTime = (iso) => new Date(`${iso}T12:00:00`).getTime();
  const iso = (t) => new Date(t).toISOString().slice(0, 10);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = false) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
    return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s;
  };
  const short = (v) => {
    const a = Math.abs(v);
    const s = a >= 1000 ? `$${(a / 1000).toFixed(a >= 10000 ? 0 : 1)}k` : `$${Math.round(a)}`;
    return v < 0 ? `−${s}` : s;
  };
  const fmtDate = (t, opts = { month: "short", day: "numeric", year: "numeric" }) => new Date(t).toLocaleDateString("en-US", opts);

  /* ---------- Data ---------- */
  async function load(force = false) {
    if (!client() || loading) return;
    if (!force && Date.now() - lastLoad < (data ? 20000 : 5000)) return;
    loading = true;
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { data = null; return; }
      const [tr, cap, snap] = await Promise.all([
        client().from("trades").select("trade_date,pnl,fees,symbol").order("trade_date").limit(10000),
        client().from("capital_transactions").select("entry_date,type,amount,note").order("entry_date").limit(5000),
        client().from("account_balance_snapshots").select("balance_date,balance").order("balance_date").limit(5000),
      ]);
      if (tr.error) throw tr.error;
      data = build(tr.data || [], cap.data || [], snap.data || []);
    } catch (error) {
      console.warn("Equity chart:", error);
    } finally {
      lastLoad = Date.now();
      loading = false;
      render();
    }
  }

  function build(trades, capital, snapshots) {
    const byDay = new Map();
    const day = (d) => {
      if (!byDay.has(d)) byDay.set(d, { date: d, pnl: 0, trades: 0, flows: [] });
      return byDay.get(d);
    };
    for (const t of trades) {
      const d = day(t.trade_date);
      d.pnl += (Number(t.pnl) || 0) - (Number(t.fees) || 0);
      d.trades++;
    }
    for (const c of capital) {
      const amt = Math.abs(Number(c.amount) || 0) * (/withdraw/i.test(c.type || "") ? -1 : 1);
      day(c.entry_date).flows.push({ amount: amt, note: c.note || "", type: amt < 0 ? "Withdrawal" : "Deposit" });
    }
    const days = [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date));
    let balance = 0, deposited = 0, cumPnl = 0;
    let peakPnl = 0, peakPnlDate = null, maxDD = 0, ddFrom = null, ddTo = null;
    let peakBal = -Infinity, peakBalDate = null, lowBal = Infinity, lowBalDate = null;
    const points = []; // balance line points (x can repeat for deposit steps)
    const rows = [];
    for (const d of days) {
      const t = toTime(d.date);
      const open = balance;
      if (d.trades) {
        balance += d.pnl;
        cumPnl += d.pnl;
        points.push({ t, v: balance });
        if (cumPnl > peakPnl) { peakPnl = cumPnl; peakPnlDate = d.date; }
        if (peakPnl - cumPnl > maxDD) { maxDD = peakPnl - cumPnl; ddFrom = peakPnlDate; ddTo = d.date; }
        if (deposited > 0) {
          if (balance < lowBal) { lowBal = balance; lowBalDate = d.date; }
        }
      }
      const flow = d.flows.reduce((s, f) => s + f.amount, 0);
      if (d.flows.length) {
        if (!points.length) points.push({ t, v: 0 });
        balance += flow;
        deposited += flow;
        points.push({ t, v: balance, flow: true });
      }
      if (balance > peakBal) { peakBal = balance; peakBalDate = d.date; }
      rows.push({ ...d, t, open, close: balance, deposited, flow });
    }
    const snaps = snapshots.map((s) => {
      const t = toTime(s.balance_date);
      const row = [...rows].reverse().find((r) => r.t <= t);
      const expected = row ? row.close : 0;
      return { t, date: s.balance_date, v: Number(s.balance) || 0, diff: (Number(s.balance) || 0) - expected };
    });
    // one dot per date: keep the last recorded snapshot of each day
    const snapByDay = [...snaps.reduce((m, s) => m.set(s.date, s), new Map()).values()];
    const tradeDays = rows.filter((r) => r.trades);
    return {
      rows, points, snaps: snapByDay, balance, deposited, pnl: cumPnl,
      peakBal, peakBalDate, lowBal: lowBal === Infinity ? null : lowBal, lowBalDate,
      maxDD, ddFrom, ddTo,
      green: tradeDays.filter((r) => r.pnl > 0).length, tradeDays: tradeDays.length,
      lastSnap: snaps.length ? snaps[snaps.length - 1] : null,
    };
  }

  /* ---------- Scales ---------- */
  function niceTicks(min, max, count = 5) {
    if (min === max) { min -= 1; max += 1; }
    const raw = (max - min) / count;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const out = [];
    for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v * 100) / 100);
    return out;
  }

  function timeTicks(t0, t1) {
    const span = (t1 - t0) / DAY;
    const out = [];
    if (span <= 45) {
      let t = t0;
      while (t <= t1) { out.push({ t, label: fmtDate(t, { month: "short", day: "numeric" }) }); t += 7 * DAY; }
      return out;
    }
    const d = new Date(t0); d.setDate(1); d.setHours(12, 0, 0, 0);
    if (d.getTime() < t0) d.setMonth(d.getMonth() + 1);
    const every = span > 400 ? 3 : 1;
    while (d.getTime() <= t1) {
      if (d.getMonth() % every === 0 || every === 1) out.push({ t: d.getTime(), label: d.toLocaleDateString("en-US", d.getMonth() === 0 ? { month: "short", year: "numeric" } : { month: "short" }) });
      d.setMonth(d.getMonth() + 1);
    }
    return out;
  }

  /* ---------- Rendering ---------- */
  function stat(label, value, sub, cls = "") {
    return `<div class="eq-stat"><span>${label}</span><strong class="${cls}">${value}</strong><small>${sub}</small></div>`;
  }

  function headerHtml(d) {
    const ret = d.deposited > 0 ? (d.pnl / d.deposited) * 100 : 0;
    const tone = (v) => (v > 0.004 ? "up" : v < -0.004 ? "down" : "");
    const recon = d.lastSnap
      ? Math.abs(d.lastSnap.diff) < 0.01
        ? `<span class="eq-ok" title="Your latest recorded balance matches your trades and deposits">✓ Matches recorded balance (${esc(fmtDate(d.lastSnap.t, { month: "short", day: "numeric" }))})</span>`
        : `<span class="eq-warn" title="Your latest recorded balance differs from trades + deposits. A trade, fee or deposit may be missing.">! Recorded balance ${esc(money(d.lastSnap.v))} differs by ${esc(money(d.lastSnap.diff, true))}</span>`
      : "";
    return `
      <div class="eq-head">
        <div><p>ACCOUNT EQUITY</p><h2>Balance over time</h2></div>
        <div class="eq-hero">
          <strong>${esc(money(d.balance))}</strong>
          <small class="${tone(d.pnl)}">${esc(money(d.pnl, true))} (${ret >= 0 ? "+" : "−"}${Math.abs(ret).toFixed(1)}%) on ${esc(money(d.deposited))} deposited</small>
          ${recon}
        </div>
      </div>
      <div class="eq-stats">
        ${stat("Money deposited", esc(money(d.deposited)), `${d.rows.filter((r) => r.flows.length).length} deposit${d.rows.filter((r) => r.flows.length).length === 1 ? "" : "s"}`)}
        ${stat("Trading P&amp;L", esc(money(d.pnl, true)), `${ret >= 0 ? "+" : "−"}${Math.abs(ret).toFixed(1)}% of deposits`, tone(d.pnl))}
        ${stat("Peak balance", esc(money(d.peakBal)), d.peakBalDate ? esc(fmtDate(toTime(d.peakBalDate))) : "—")}
        ${stat("Lowest balance", d.lowBal === null ? "—" : esc(money(d.lowBal)), d.lowBalDate ? esc(fmtDate(toTime(d.lowBalDate))) : "—")}
        ${stat("Largest drawdown", d.maxDD ? esc(money(-d.maxDD)) : "$0.00", d.ddFrom && d.ddTo ? `${esc(fmtDate(toTime(d.ddFrom), { month: "short", day: "numeric" }))} → ${esc(fmtDate(toTime(d.ddTo), { month: "short", day: "numeric" }))}` : "Trading P&amp;L, peak to low", d.maxDD ? "down" : "")}
        ${stat("Green days", `${d.green}/${d.tradeDays}`, d.tradeDays ? `${Math.round((d.green / d.tradeDays) * 100)}% of trading days` : "—")}
      </div>
      <div class="eq-toolbar">
        <div class="eq-legend">
          <span><i class="eq-key-line"></i>Balance</span>
          <span><i class="eq-key-dash"></i>Money deposited</span>
          <span><i class="eq-key-dep">▲</i>Deposit</span>
          <span><i class="eq-key-snap"></i>Recorded balance</span>
        </div>
        <div class="eq-range" role="group" aria-label="Time range">
          ${RANGES.map(([k, l]) => `<button type="button" data-range="${k}" aria-pressed="${range === k}">${l}</button>`).join("")}
        </div>
      </div>`;
  }

  function chartSvg(d, width) {
    const lastT = d.rows.length ? d.rows[d.rows.length - 1].t : Date.now();
    const firstT = d.rows.length ? d.rows[0].t : lastT - 30 * DAY;
    const endT = Math.max(lastT, Date.now() - DAY / 2);
    const startT = range === "all" ? firstT : Math.max(firstT, endT - Number(range) * DAY);
    const t0 = startT - (endT - startT) * 0.015, t1 = endT + (endT - startT) * 0.015;

    // series within range (carry the value just before the range in as the start)
    const before = [...d.points].reverse().find((p) => p.t < startT);
    const pts = [...(before ? [{ t: startT, v: before.v }] : []), ...d.points.filter((p) => p.t >= startT)];
    if (pts.length) pts.push({ t: endT, v: pts[pts.length - 1].v, tail: true });
    const depAt = (t) => { let v = 0; for (const r of d.rows) { if (r.t <= t && r.flows.length) v = r.deposited; } return v; };
    const depSteps = [];
    { let cur = depAt(startT - 1); depSteps.push({ t: startT, v: cur });
      for (const r of d.rows) if (r.flows.length && r.t >= startT) { depSteps.push({ t: r.t, v: cur }); cur = r.deposited; depSteps.push({ t: r.t, v: cur }); }
      depSteps.push({ t: endT, v: cur }); }
    const rows = d.rows.filter((r) => r.t >= startT && r.trades);
    const snaps = d.snaps.filter((s) => s.t >= startT);

    const vals = [...pts.map((p) => p.v), ...depSteps.map((p) => p.v), ...snaps.map((s) => s.v), 0];
    const yt = niceTicks(Math.min(...vals), Math.max(...vals), 5);
    const pnlMax = Math.max(1, ...rows.map((r) => Math.abs(r.pnl)));

    const padL = 56, padR = 16, top = 14, mainH = 250, gap = 34, barH = 92, axisH = 26;
    const H = top + mainH + gap + barH + axisH;
    const W = Math.max(320, width);
    const x = (t) => padL + ((t - t0) / (t1 - t0)) * (W - padL - padR);
    const y = (v) => top + mainH - ((v - yt[0]) / (yt[yt.length - 1] - yt[0])) * mainH;
    const barMid = top + mainH + gap + barH / 2;
    const yb = (v) => barMid - (v / pnlMax) * (barH / 2 - 4);

    const line = (arr) => arr.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
    // balance only changes when you trade or deposit, so draw it as steps
    const step = (arr) => arr.map((p, i) => (i ? `H${x(p.t).toFixed(1)}V${y(p.v).toFixed(1)}` : `M${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`)).join("");
    const balPath = step(pts);
    const depPath = line(depSteps);
    // area between balance and deposits, clipped into above (green) / below (red)
    const areaPath = pts.length ? `${balPath}L${x(endT).toFixed(1)},${y(depSteps[depSteps.length - 1].v).toFixed(1)}${[...depSteps].reverse().map((p) => `L${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("")}Z` : "";
    const depArea = `${depPath}L${x(endT).toFixed(1)},${(top + mainH).toFixed(1)}L${x(startT).toFixed(1)},${(top + mainH).toFixed(1)}Z`;

    const grid = yt.map((v) => `<line class="eq-grid" x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="eq-axis" x="${padL - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${esc(short(v))}</text>`).join("");
    const xt = timeTicks(startT, endT).map((k) => `<line class="eq-grid eq-vgrid" x1="${x(k.t).toFixed(1)}" x2="${x(k.t).toFixed(1)}" y1="${top}" y2="${top + mainH + gap + barH}"/><text class="eq-axis" x="${x(k.t).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(k.label)}</text>`).join("");

    const span = Math.max(1, (t1 - t0) / DAY);
    const bw = Math.max(3, Math.min(14, ((W - padL - padR) / span) * 0.7));
    const bars = rows.map((r) => {
      const h = Math.max(2, Math.abs(yb(r.pnl) - barMid));
      const yy = r.pnl >= 0 ? barMid - h : barMid;
      return `<rect class="${r.pnl >= 0 ? "eq-bar-up" : "eq-bar-down"}" x="${(x(r.t) - bw / 2).toFixed(1)}" y="${yy.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(3, bw / 2).toFixed(1)}"/>`;
    }).join("");

    const deps = d.rows.filter((r) => r.flows.length && r.t >= startT).map((r) => {
      const amt = r.flows.reduce((s, f) => s + f.amount, 0);
      const label = `${amt >= 0 ? "+" : "−"}${short(Math.abs(amt)).replace("−", "")}`;
      return `<g class="eq-dep"><line x1="${x(r.t).toFixed(1)}" x2="${x(r.t).toFixed(1)}" y1="${top}" y2="${top + mainH}"/><text x="${(x(r.t) + 5).toFixed(1)}" y="${top + mainH - 7}">▲ ${esc(label)}${r.flows[0].note ? ` · ${esc(r.flows[0].note)}` : ""}</text></g>`;
    }).join("");

    const snapDots = snaps.map((s) => `<rect class="eq-snap ${Math.abs(s.diff) < 0.01 ? "" : "off"}" x="${(x(s.t) - 5).toFixed(1)}" y="${(y(s.v) - 5).toFixed(1)}" width="10" height="10" transform="rotate(45 ${x(s.t).toFixed(1)} ${y(s.v).toFixed(1)})"/>`).join("");
    const dayDots = pts.filter((p) => !p.tail && p.t >= startT).map((p) => `<circle class="eq-dot" cx="${x(p.t).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="3"/>`).join("");
    const last = pts[pts.length - 1];
    const endLabel = last ? `<circle class="eq-end" cx="${x(last.t).toFixed(1)}" cy="${y(last.v).toFixed(1)}" r="5"/>` : "";

    const uid = `eq${Math.random().toString(36).slice(2, 7)}`;
    return {
      svg: `<svg class="eq-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Account balance over time with daily profit and loss">
        <defs>
          <clipPath id="${uid}a"><path d="${depPath}L${x(endT)},${top - 2}L${x(startT)},${top - 2}Z"/></clipPath>
          <clipPath id="${uid}b"><path d="${depPath}L${x(endT)},${top + mainH + 2}L${x(startT)},${top + mainH + 2}Z"/></clipPath>
          <linearGradient id="${uid}g" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--green)" stop-opacity=".30"/><stop offset="1" stop-color="var(--green)" stop-opacity=".04"/></linearGradient>
          <linearGradient id="${uid}r" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="var(--red)" stop-opacity=".06"/><stop offset="1" stop-color="var(--red)" stop-opacity=".26"/></linearGradient>
        </defs>
        ${grid}${xt}
        <path class="eq-dep-area" d="${depArea}"/>
        <path d="${areaPath}" fill="url(#${uid}g)" clip-path="url(#${uid}a)"/>
        <path d="${areaPath}" fill="url(#${uid}r)" clip-path="url(#${uid}b)"/>
        <path class="eq-dep-line" d="${depPath}"/>
        ${deps}
        <path class="eq-line" d="${balPath}"/>
        ${dayDots}${snapDots}${endLabel}
        <text class="eq-panel-label" x="${padL}" y="${top + mainH + gap - 10}">DAILY P&amp;L</text>
        <line class="eq-zero" x1="${padL}" x2="${W - padR}" y1="${barMid}" y2="${barMid}"/>
        <text class="eq-axis" x="${padL - 8}" y="${barMid + 4}" text-anchor="end">$0</text>
        <text class="eq-axis" x="${padL - 8}" y="${yb(pnlMax) + 4}" text-anchor="end">${esc(short(pnlMax))}</text>
        <text class="eq-axis" x="${padL - 8}" y="${yb(-pnlMax) + 4}" text-anchor="end">${esc(short(-pnlMax))}</text>
        ${bars}
        <line class="eq-cross" x1="0" x2="0" y1="${top}" y2="${top + mainH + gap + barH}" visibility="hidden"/>
        <circle class="eq-hover-dot" r="6" visibility="hidden"/>
        <rect class="eq-hit" x="${padL}" y="${top}" width="${W - padL - padR}" height="${mainH + gap + barH}"/>
      </svg>`,
      x, y, startT, endT, top, mainH, gap, barH,
    };
  }

  function tooltipHtml(d, t) {
    const rowsUpTo = d.rows.filter((r) => r.t <= t);
    const r = rowsUpTo[rowsUpTo.length - 1];
    if (!r) return "";
    const sameDay = iso(r.t) === iso(t);
    const snap = d.snaps.find((s) => s.date === r.date);
    let h = `<strong>${esc(fmtDate(r.t, { weekday: "short", month: "short", day: "numeric", year: "numeric" }))}</strong>`;
    h += `<div><span>Balance</span><b>${esc(money(r.close))}</b></div>`;
    if (sameDay && r.trades) h += `<div><span>Day P&amp;L</span><b class="${r.pnl > 0.004 ? "up" : r.pnl < -0.004 ? "down" : ""}">${esc(money(r.pnl, true))}</b></div><div><span>Trades</span><b>${r.trades}</b></div>`;
    if (sameDay && r.flows.length) r.flows.forEach((f) => { h += `<div><span>${f.type}${f.note ? ` · ${esc(f.note)}` : ""}</span><b>${esc(money(f.amount, true))}</b></div>`; });
    h += `<div><span>Deposited to date</span><b>${esc(money(r.deposited))}</b></div>`;
    h += `<div><span>Up / down on deposits</span><b class="${r.close - r.deposited >= 0 ? "up" : "down"}">${esc(money(r.close - r.deposited, true))}</b></div>`;
    if (snap && sameDay) h += `<div class="eq-tip-snap">${Math.abs(snap.diff) < 0.01 ? "✓ Matches your recorded balance" : `Recorded ${esc(money(snap.v))} (${esc(money(snap.diff, true))})`}</div>`;
    if (!sameDay) h += `<div class="eq-tip-quiet">No trades this day</div>`;
    return h;
  }

  function tableHtml(d) {
    const rows = [...d.rows].reverse().map((r) => `<tr><td>${esc(fmtDate(r.t))}</td><td>${r.trades || ""}</td><td class="${r.pnl > 0 ? "up" : r.pnl < 0 ? "down" : ""}">${r.trades ? esc(money(r.pnl, true)) : ""}</td><td>${r.flows.length ? esc(money(r.flows.reduce((s, f) => s + f.amount, 0), true)) : ""}</td><td>${esc(money(r.close))}</td></tr>`).join("");
    return `<details class="eq-table"><summary>View as table</summary><div><table><thead><tr><th>Date</th><th>Trades</th><th>Day P&amp;L</th><th>Deposit</th><th>Balance</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
  }

  function draw(card) {
    const wrap = card.querySelector(".eq-chart");
    if (!wrap || !data) return;
    const width = Math.floor(wrap.clientWidth || card.clientWidth - 40);
    if (width < 50) return;
    const c = chartSvg(data, width);
    wrap.innerHTML = `${c.svg}<div class="eq-tip" hidden></div>`;
    const svg = wrap.querySelector("svg"), tip = wrap.querySelector(".eq-tip");
    const cross = svg.querySelector(".eq-cross"), dot = svg.querySelector(".eq-hover-dot");
    const candidates = data.rows.filter((r) => r.t >= c.startT);
    const move = (ev) => {
      const box = svg.getBoundingClientRect();
      const px = ((ev.clientX - box.left) / box.width) * svg.viewBox.baseVal.width;
      let best = null, bestD = Infinity;
      for (const r of candidates) { const dd = Math.abs(c.x(r.t) - px); if (dd < bestD) { bestD = dd; best = r; } }
      if (!best) return;
      const bx = c.x(best.t);
      cross.setAttribute("x1", bx); cross.setAttribute("x2", bx); cross.setAttribute("visibility", "visible");
      dot.setAttribute("cx", bx); dot.setAttribute("cy", c.y(best.close)); dot.setAttribute("visibility", "visible");
      tip.innerHTML = tooltipHtml(data, best.t);
      tip.hidden = false;
      const scale = box.width / svg.viewBox.baseVal.width;
      const left = bx * scale, tw = tip.offsetWidth;
      tip.style.left = `${Math.min(Math.max(8, left + 14 + tw > box.width ? left - tw - 14 : left + 14), box.width - tw - 8)}px`;
      tip.style.top = `${Math.max(8, c.y(best.close) * scale - 40)}px`;
    };
    const leave = () => { tip.hidden = true; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
    const hit = svg.querySelector(".eq-hit");
    hit.addEventListener("pointermove", move);
    hit.addEventListener("pointerdown", move);
    hit.addEventListener("pointerleave", leave);
  }

  function dropOrphans() { document.querySelectorAll(".gj-equity-card").forEach((c) => { if (!c.parentElement?.matches(".analytics-grid")) c.remove(); }); }
  function render() {
    dropOrphans();
    const old = document.querySelector(".analytics-grid > .compounded-card");
    let card = document.querySelector(".analytics-grid > .gj-equity-card");
    if (!old || !data || !data.rows.length) { card?.remove(); old?.classList.remove("gj-hidden"); return; }
    if (!card) {
      card = document.createElement("article");
      card.className = "analytics-card gj-equity-card";
      card.addEventListener("click", (e) => {
        const b = e.target.closest("[data-range]");
        if (!b) return;
        range = b.dataset.range;
        card._sig = "";
        render();
      });
    }
    if (card.previousElementSibling !== old) old.after(card);
    old.classList.add("gj-hidden");
    const sig = JSON.stringify([data.balance, data.rows.length, data.snaps.length, range, data.deposited]);
    if (card._sig !== sig) {
      card._sig = sig;
      card.innerHTML = `${headerHtml(data)}<div class="eq-chart"></div>${tableHtml(data)}<p class="eq-foot">Balance = deposits + every logged trade (after fees). Diamonds are balances you recorded in Capital: filled means it matches to the cent, hollow means it doesn't.</p>`;
      draw(card);
      ro?.disconnect();
      ro = new ResizeObserver(() => { const w = card.querySelector(".eq-chart")?.clientWidth; if (w && w !== card._w) { card._w = w; draw(card); } });
      ro.observe(card);
    }
  }

  let queued = false;
  function sync() {
    // React can reuse the Analytics grid element for another page; drop a card left behind there.
    dropOrphans();
    const open = !!document.querySelector(".trade-modal, .capital-modal, [role=dialog]");
    if (modalOpen && !open) setTimeout(() => load(true), 700);
    modalOpen = open;
    if (document.querySelector(".analytics-grid > .compounded-card")) { if (!data) load(); render(); }
  }
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  window.addEventListener("gj:trades-changed", () => load(true));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  sync();
})();
