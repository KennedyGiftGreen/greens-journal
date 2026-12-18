/* Greens Journal — Monthly report
   A "Monthly report" page in the sidebar. Pick any month you traded and get:
   - the month's result, balance start → end, and how it compares with the month before
   - a day-by-day chart of daily P&L and the running total
   - key takeaways written from your numbers
   - discipline: rules followed, mistake tags, loss-limit breaks, checklist, review ratings
   - what worked by setup, session, weekday and emotion
   - each week of the month with your weekly review notes
   - best and worst trades
   "Print / Save PDF" gives a clean one-document version. Everything is read-only:
   the report only reads your journal, it never changes it. */
(() => {
  const VIEW = "monthly-report";
  const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const client = () => window.greensJournalSupabase;
  let currentView = "";
  let month = ""; // "YYYY-MM"
  let state = { status: "idle", trades: [], cash: [], reviews: [], checks: new Map(), analyses: [], limits: null, error: "", loadedAt: 0 };
  let ro = null;

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = true) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
    return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s;
  };
  const shortMoney = (v) => { const a = Math.abs(v); const s = a >= 1000 ? `$${(a / 1000).toFixed(1)}k` : `$${Math.round(a)}`; return v < -0.004 ? `−${s}` : v > 0.004 ? `+${s}` : "$0"; };
  const tone = (v) => (v > 0.004 ? "up" : v < -0.004 ? "down" : "");
  const pct = (v, d = 0) => (v === null || !Number.isFinite(v) ? "—" : `${v.toFixed(d)}%`);
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const tagsOf = (t) => (Array.isArray(t.mistakes) ? t.mistakes : typeof t.mistakes === "string" && t.mistakes ? t.mistakes.split(/[,;]/) : []).map((m) => String(m).trim()).filter(Boolean);
  const pad = (n) => String(n).padStart(2, "0");
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dateOf = (iso) => new Date(`${iso}T12:00:00`);
  const addDays = (iso, n) => { const d = dateOf(iso); d.setDate(d.getDate() + n); return isoOf(d); };
  const weekStart = (iso) => { const d = dateOf(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoOf(d); };
  const monthName = (key, opts = { month: "long", year: "numeric" }) => new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, 1).toLocaleDateString("en-US", opts);
  const thisMonth = () => isoOf(new Date()).slice(0, 7);
  const daysIn = (key) => new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)), 0).getDate();
  const dayLabel = (iso) => dateOf(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const clean = (s) => String(s || "").replace(/^\s*[•\-]\s*/gm, "").trim();
  const missing = (e) => e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(e.message || ""));

  /* ---------- data ---------- */
  async function load(force = false) {
    if (!client()) return;
    if (!force && state.status === "ready" && Date.now() - state.loadedAt < 15000) return;
    if (state.status !== "ready") { state.status = "loading"; render(); }
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { state.status = "signed-out"; render(); return; }
      state.limits = sess.session.user?.user_metadata?.gj_limits || null;
      const [tr, ct, rv, ck, da] = await Promise.all([
        client().from("trades").select("id,trade_date,pnl,fees,setup,session,symbol,direction,grade,rules_followed,mistakes,emotion,created_at").order("trade_date").order("id").limit(10000),
        client().from("capital_transactions").select("entry_date,type,amount").order("entry_date").limit(5000),
        client().from("weekly_reviews").select("week_start,worked,stop_doing,focus,rating").limit(1000),
        client().from("trade_checklists").select("trade_id,checks").limit(10000),
        client().from("daily_analyses").select("analysis_date").limit(5000),
      ]);
      if (tr.error) throw tr.error;
      state.trades = tr.data || [];
      state.cash = ct.error ? [] : ct.data || [];
      state.reviews = rv.error ? [] : rv.data || [];
      state.checks = ck.error ? new Map() : new Map((ck.data || []).map((c) => [String(c.trade_id), c.checks || {}]));
      state.analyses = da.error && !missing(da.error) ? [] : (da.data || []).map((a) => a.analysis_date);
      state.status = "ready";
      state.loadedAt = Date.now();
      const months = tradedMonths();
      if (!month || (!months.includes(month) && month !== thisMonth())) month = months.includes(thisMonth()) ? thisMonth() : months[0] || thisMonth();
    } catch (e) {
      state.status = "error";
      state.error = e.message || String(e);
    }
    render();
  }
  const tradedMonths = () => [...new Set(state.trades.map((t) => String(t.trade_date).slice(0, 7)))].sort().reverse();
  const cashSign = (c) => (/withdraw|payout|out/i.test(c.type || "") ? -1 : 1) * Math.abs(Number(c.amount) || 0);

  /* ---------- numbers ---------- */
  function statsOf(list) {
    const nets = list.map(net);
    const total = nets.reduce((a, n) => a + n, 0);
    const w = nets.filter((n) => n > 0), l = nets.filter((n) => n < 0);
    const gw = w.reduce((a, n) => a + n, 0), gl = Math.abs(l.reduce((a, n) => a + n, 0));
    const days = new Map();
    for (const t of list) {
      const d = days.get(t.trade_date) || { date: t.trade_date, net: 0, count: 0 };
      d.net += net(t); d.count += 1; days.set(t.trade_date, d);
    }
    const dayList = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
    let run = 0, peak = 0, dd = 0, ws = 0, ls = 0, bw = 0, bl = 0;
    for (const n of nets) {
      run += n; peak = Math.max(peak, run); dd = Math.max(dd, peak - run);
      if (n > 0) { ws += 1; ls = 0; } else if (n < 0) { ls += 1; ws = 0; } else { ws = 0; ls = 0; }
      bw = Math.max(bw, ws); bl = Math.max(bl, ls);
    }
    const ruled = list.filter((t) => t.rules_followed !== null && t.rules_followed !== undefined);
    return {
      count: list.length, total, wins: w.length, losses: l.length,
      winRate: list.length ? (w.length / list.length) * 100 : null,
      pf: gl ? gw / gl : null, gw, gl,
      avgW: w.length ? gw / w.length : 0, avgL: l.length ? gl / l.length : 0,
      expectancy: list.length ? total / list.length : 0,
      days: dayList, green: dayList.filter((d) => d.net > 0.004).length, red: dayList.filter((d) => d.net < -0.004).length,
      best: dayList.reduce((b, d) => (!b || d.net > b.net ? d : b), null),
      worst: dayList.reduce((b, d) => (!b || d.net < b.net ? d : b), null),
      maxDD: dd, winStreak: bw, lossStreak: bl,
      rulesPct: ruled.length ? (ruled.filter((t) => t.rules_followed).length / ruled.length) * 100 : null,
    };
  }
  const ratio = (s) => (s.avgW && s.avgL ? s.avgW / s.avgL : null);
  function balanceAround(key) {
    const start = `${key}-01`, end = `${key}-${pad(daysIn(key))}`;
    let before = 0, during = 0;
    for (const c of state.cash) { const v = cashSign(c); if (c.entry_date < start) before += v; else if (c.entry_date <= end) during += v; }
    for (const t of state.trades) if (t.trade_date < start) before += net(t);
    return { start: before, deposits: during };
  }
  function groupBy(list, keyFn) {
    const m = new Map();
    for (const t of list) { const k = keyFn(t) || "Not set"; if (!m.has(k)) m.set(k, []); m.get(k).push(t); }
    return [...m.entries()].map(([k, l]) => {
      const n = l.map(net), p = n.reduce((a, b) => a + b, 0);
      return { k, n: l.length, p, wr: (n.filter((x) => x > 0).length / l.length) * 100 };
    }).sort((a, b) => b.p - a.p);
  }
  function limitBreaks(list, s) {
    const L = state.limits || {};
    const out = { any: !!(L.daily || L.perTrade || L.maxTrades), daily: [], perTrade: [], overtrade: [], cost: 0 };
    if (!out.any) return out;
    if (L.daily) out.daily = s.days.filter((d) => d.net <= -Math.abs(L.daily));
    if (L.perTrade) out.perTrade = list.filter((t) => net(t) <= -Math.abs(L.perTrade));
    if (L.maxTrades) out.overtrade = s.days.filter((d) => d.count > L.maxTrades);
    const bad = new Set([...out.daily.map((d) => d.date), ...out.overtrade.map((d) => d.date)]);
    out.cost = s.days.filter((d) => bad.has(d.date) && d.net < 0).reduce((a, d) => a + d.net, 0)
      + out.perTrade.filter((t) => !bad.has(t.trade_date)).reduce((a, t) => a + net(t), 0);
    return out;
  }

  /* ---------- page pieces ---------- */
  function deltaHtml(cur, prev, fmt, betterHigh = true) {
    if (prev === null || prev === undefined || cur === null || cur === undefined || !Number.isFinite(cur) || !Number.isFinite(prev)) return `<em class="mr-delta">—</em>`;
    const d = cur - prev;
    if (Math.abs(d) < 0.005) return `<em class="mr-delta">same</em>`;
    const good = betterHigh ? d > 0 : d < 0;
    if (betterHigh === null) return `<em class="mr-delta" title="Compared with the previous month you traded">${d > 0 ? "▲" : "▼"} ${esc(fmt(Math.abs(d)))}</em>`;
    return `<em class="mr-delta ${good ? "good" : "bad"}">${d > 0 ? "▲" : "▼"} ${esc(fmt(Math.abs(d)))}</em>`;
  }

  function chartSvg(key, s, width) {
    const W = Math.max(280, Math.round(width)), H = 230, padL = 54, padR = 14, padT = 14, padB = 28;
    const n = daysIn(key);
    const byDate = new Map(s.days.map((d) => [d.date, d]));
    let run = 0;
    const pts = [];
    for (let i = 1; i <= n; i++) { const d = byDate.get(`${key}-${pad(i)}`); if (d) run += d.net; pts.push({ i, day: d, run }); }
    const vals = [0, ...pts.map((p) => p.run), ...s.days.map((d) => d.net)];
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi - lo < 1) { hi += 1; lo -= 1; }
    const span = hi - lo; hi += span * 0.08; lo -= span * 0.08;
    const x = (i) => padL + ((i - 0.5) / n) * (W - padL - padR);
    const y = (v) => padT + ((hi - v) / (hi - lo)) * (H - padT - padB);
    const step = (() => { const raw = (hi - lo) / 4; const p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= raw) || raw; })();
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const bw = Math.max(3, Math.min(22, ((W - padL - padR) / n) * 0.62));
    const grid = ticks.map((v) => `<g><line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="${Math.abs(v) < 1e-9 ? "zero" : "grid"}"/><text x="${padL - 8}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(shortMoney(v).replace("+", ""))}</text></g>`).join("");
    const labelsEvery = n > 20 ? 5 : n > 10 ? 2 : 1;
    const xl = pts.filter((p) => p.i === 1 || p.i % labelsEvery === 0).map((p) => `<text x="${x(p.i).toFixed(1)}" y="${H - 9}" text-anchor="middle">${p.i}</text>`).join("");
    const bars = s.days.map((d) => {
      const i = Number(d.date.slice(8, 10)), top = Math.min(y(d.net), y(0)), h = Math.max(2, Math.abs(y(d.net) - y(0)));
      return `<rect class="bar ${d.net >= 0 ? "pos" : "neg"}" x="${(x(i) - bw / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(4, bw / 2).toFixed(1)}"/>`;
    }).join("");
    const firstI = s.days.length ? Number(s.days[0].date.slice(8, 10)) : 1;
    let path = `M${x(firstI).toFixed(1)},${y(0).toFixed(1)}`, prevRun = 0;
    for (const p of pts) {
      if (p.i < firstI) continue;
      if (p.run !== prevRun) path += `L${x(p.i).toFixed(1)},${y(prevRun).toFixed(1)}L${x(p.i).toFixed(1)},${y(p.run).toFixed(1)}`;
      prevRun = p.run;
    }
    const lastI = Math.min(n, key === thisMonth() ? new Date().getDate() : n);
    path += `L${x(Math.max(lastI, firstI)).toFixed(1)},${y(prevRun).toFixed(1)}`;
    const dots = s.days.map((d) => { const p = pts[Number(d.date.slice(8, 10)) - 1]; return `<circle class="dot" cx="${x(p.i).toFixed(1)}" cy="${y(p.run).toFixed(1)}" r="4"/>`; }).join("");
    const hits = pts.map((p) => `<rect class="hit" data-i="${p.i}" x="${(x(p.i) - (W - padL - padR) / n / 2).toFixed(1)}" y="${padT}" width="${((W - padL - padR) / n).toFixed(1)}" height="${H - padT - padB}"/>`).join("");
    return `<svg class="mr-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Daily P&L and running total for ${esc(monthName(key))}">
      <g class="axis">${grid}${xl}</g><g>${bars}</g><path class="run" d="${path}"/><g>${dots}</g><line class="cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" style="display:none"/><g>${hits}</g></svg>`;
  }

  function chartTipData(key, s) {
    const byDate = new Map(s.days.map((d) => [d.date, d]));
    let run = 0;
    const out = [];
    for (let i = 1; i <= daysIn(key); i++) { const d = byDate.get(`${key}-${pad(i)}`); if (d) run += d.net; out.push({ date: `${key}-${pad(i)}`, day: d, run }); }
    return out;
  }

  function takeaways(list, s, prevS, prevKey, breaks, setups, sessions) {
    const out = [];
    if (!s.count) return out;
    if (setups.length > 1) {
      const best = setups[0], worst = setups[setups.length - 1];
      if (best.p > 0) out.push({ t: "good", h: `Best setup: ${best.k}`, d: `${money(best.p)} over ${best.n} trade${best.n === 1 ? "" : "s"} (${pct(best.wr)} win rate).` });
      if (worst.p < 0) out.push({ t: "bad", h: `Costliest setup: ${worst.k}`, d: `${money(worst.p)} over ${worst.n} trade${worst.n === 1 ? "" : "s"}. Decide if it stays in your playbook.` });
    } else if (setups.length === 1) {
      out.push({ t: setups[0].p >= 0 ? "good" : "bad", h: `All trades were ${setups[0].k}`, d: `${money(setups[0].p)} from ${setups[0].n} trade${setups[0].n === 1 ? "" : "s"}.` });
    }
    const sess = sessions.filter((x) => x.k !== "Not set");
    if (sess.length > 1 && sess[sess.length - 1].p < 0) out.push({ t: "bad", h: `Weakest session: ${sess[sess.length - 1].k}`, d: `${money(sess[sess.length - 1].p)} across ${sess[sess.length - 1].n} trade${sess[sess.length - 1].n === 1 ? "" : "s"}.` });
    const r = ratio(s);
    if (r !== null) out.push(r >= 1 ? { t: "good", h: `Wins bigger than losses (${r.toFixed(2)} : 1)`, d: `Avg win ${money(s.avgW)} vs avg loss ${money(-s.avgL)}.` } : { t: "bad", h: `Losses bigger than wins (${r.toFixed(2)} : 1)`, d: `Avg loss ${money(-s.avgL)} vs avg win ${money(s.avgW)}. Cutting losers sooner is the fastest fix.` });
    else if (s.losses && !s.wins) out.push({ t: "bad", h: "No winning trades this month", d: `${s.losses} loss${s.losses === 1 ? "" : "es"} totalling ${money(-s.gl)}.` });
    if (s.worst && s.worst.net < 0 && s.red > 1 && s.gl > 0) {
      const redTotal = s.days.filter((d) => d.net < 0).reduce((a, d) => a + Math.abs(d.net), 0);
      const share = redTotal ? Math.abs(s.worst.net) / redTotal : 0;
      if (share >= 0.4) out.push({ t: "bad", h: "One day did most of the damage", d: `${dayLabel(s.worst.date)}: ${money(s.worst.net)}, ${Math.round(share * 100)}% of everything lost on red days.` });
    }
    if (breaks.any) {
      const n = breaks.daily.length + breaks.perTrade.length + breaks.overtrade.length;
      out.push(n ? { t: "bad", h: `Loss limits broken ${n} time${n === 1 ? "" : "s"}`, d: `Those days and trades cost ${money(breaks.cost)}.` } : { t: "good", h: "Stayed inside your loss limits", d: "No day, trade or trade count went past your limits." });
    }
    const tags = topTags(list);
    if (tags.length) out.push({ t: "bad", h: `Most common mistake: ${tags[0].k}`, d: `${tags[0].n}× this month, ${money(tags[0].p)} on those trades.` });
    if (s.rulesPct !== null) out.push(s.rulesPct >= 99.5 ? { t: "good", h: "Rules followed on every trade", d: "Keep the same standard next month." } : { t: "bad", h: `Rules followed on ${pct(s.rulesPct)} of trades`, d: "Aim for every trade next month." });
    if (prevS && prevS.count) {
      const d = s.total - prevS.total;
      out.push({ t: d >= 0 ? "good" : "bad", h: d >= 0 ? `Better than ${monthName(prevKey, { month: "long" })}` : `Worse than ${monthName(prevKey, { month: "long" })}`, d: `${money(d)} compared with ${money(prevS.total)} last time.` });
    }
    return out.slice(0, 6);
  }
  function topTags(list) {
    const m = new Map();
    for (const t of list) for (const g of tagsOf(t)) { const x = m.get(g) || { k: g, n: 0, p: 0 }; x.n += 1; x.p += net(t); m.set(g, x); }
    return [...m.values()].sort((a, b) => b.n - a.n || a.p - b.p);
  }

  function breakdownHtml(title, rows) {
    if (!rows.length) return "";
    const max = Math.max(1, ...rows.map((r) => Math.abs(r.p)));
    return `<article class="mr-card mr-break"><h4>${esc(title)}</h4><table><thead><tr><th>${esc(title.replace(/^By /, ""))}</th><th>Trades</th><th>Win %</th><th>Net P&amp;L</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(r.k)}</td><td>${r.n}</td><td>${pct(r.wr)}</td><td><div class="mr-cellbar"><i class="${r.p >= 0 ? "pos" : "neg"}" style="width:${Math.max(3, (Math.abs(r.p) / max) * 100).toFixed(0)}%"></i><b class="${tone(r.p)}">${esc(money(r.p))}</b></div></td></tr>`).join("")}
    </tbody></table></article>`;
  }

  function weeksHtml(key, list) {
    const start = `${key}-01`, end = `${key}-${pad(daysIn(key))}`;
    const map = new Map();
    for (const t of list) { const ws = weekStart(t.trade_date); if (!map.has(ws)) map.set(ws, []); map.get(ws).push(t); }
    const reviews = new Map(state.reviews.map((r) => [r.week_start, r]));
    const rows = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([ws, l]) => {
      const s = statsOf(l), r = reviews.get(ws);
      const a = ws < start ? start : ws, b = addDays(ws, 6) > end ? end : addDays(ws, 6);
      const range = `${dateOf(a).toLocaleDateString("en-US", { month: "short", day: "numeric" })} – ${dateOf(b).getDate()}`;
      const notes = r ? [["Worked", r.worked], ["Stop doing", r.stop_doing], ["Focus", r.focus]].filter(([, v]) => clean(v)) : [];
      return `<article class="mr-week">
        <header><div><strong>${esc(range)}</strong><small>${s.count} trade${s.count === 1 ? "" : "s"} · ${pct(s.winRate)} wins</small></div>
          <div class="mr-week-right"><b class="${tone(s.total)}">${esc(money(s.total))}</b>${r?.rating ? `<span class="mr-stars" title="Discipline ${r.rating}/5">${"★".repeat(r.rating)}${"☆".repeat(5 - r.rating)}</span>` : ""}
          <button type="button" class="mr-link" data-open-week="${ws}">${notes.length ? "Open review" : "Write review"} →</button></div></header>
        ${notes.length ? `<dl>${notes.map(([h, v]) => `<div><dt>${h}</dt><dd>${esc(clean(v)).replace(/\n+/g, "<br>")}</dd></div>`).join("")}</dl>` : `<p class="mr-muted">No review written for this week yet.</p>`}
      </article>`;
    });
    return rows.join("");
  }

  function tradeRows(list) {
    return list.map((t) => `<li><span>${esc(dateOf(t.trade_date).toLocaleDateString("en-US", { month: "short", day: "numeric" }))}</span><div><strong>${esc(t.symbol || "—")}</strong><small>${esc([t.setup, t.session, t.direction].filter(Boolean).join(" · "))}</small></div><b class="${tone(net(t))}">${esc(money(net(t)))}</b></li>`).join("");
  }

  function reportHtml() {
    const months = tradedMonths();
    const all = [...new Set([thisMonth(), ...months])].sort().reverse();
    const list = state.trades.filter((t) => String(t.trade_date).startsWith(month));
    const s = statsOf(list);
    const prevKey = months.find((m) => m < month) || null;
    const prevS = prevKey ? statsOf(state.trades.filter((t) => String(t.trade_date).startsWith(prevKey))) : null;
    const bal = balanceAround(month);
    const endBal = bal.start + bal.deposits + s.total;
    const base = bal.start > 0 ? bal.start + Math.max(0, bal.deposits) : Math.max(0, bal.deposits);
    const ret = base > 0 ? (s.total / base) * 100 : null;
    const breaks = limitBreaks(list, s);
    const setups = groupBy(list, (t) => t.setup);
    const sessions = groupBy(list, (t) => t.session);
    const weekdays = groupBy(list, (t) => DOW[(dateOf(t.trade_date).getDay() + 6) % 7]).sort((a, b) => DOW.indexOf(a.k) - DOW.indexOf(b.k));
    const emotions = groupBy(list, (t) => t.emotion);
    const tags = topTags(list);
    const ticked = list.filter((t) => state.checks.has(String(t.id)));
    const fullTick = ticked.filter((t) => { const v = Object.values(state.checks.get(String(t.id))); return v.length && v.every(Boolean); });
    const tradedWeeks = new Set(list.map((t) => weekStart(t.trade_date)));
    const monthReviews = state.reviews.filter((r) => tradedWeeks.has(r.week_start));
    const reviewed = monthReviews.filter((r) => clean(r.worked) || clean(r.stop_doing) || clean(r.focus)).length;
    const ratings = monthReviews.map((r) => r.rating).filter(Boolean);
    const avgRating = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : null;
    const analysisDays = state.analyses.filter((d) => String(d).startsWith(month)).length;
    const sorted = [...list].sort((a, b) => net(b) - net(a));
    const best3 = sorted.filter((t) => net(t) > 0).slice(0, 3), worst3 = sorted.filter((t) => net(t) < 0).reverse().slice(0, 3);
    const tk = takeaways(list, s, prevS, prevKey, breaks, setups, sessions);
    const idx = all.indexOf(month);
    const opt = all.map((m) => `<option value="${m}" ${m === month ? "selected" : ""}>${esc(monthName(m))}${months.includes(m) ? "" : " · no trades"}</option>`).join("");
    const picker = `<div class="mr-picker" role="group" aria-label="Choose month">
      <button type="button" data-step="1" ${idx >= all.length - 1 ? "disabled" : ""} aria-label="Earlier month">‹</button>
      <label><span class="sr">Month</span><select data-month>${opt}</select></label>
      <button type="button" data-step="-1" ${idx <= 0 ? "disabled" : ""} aria-label="Later month">›</button></div>`;
    const kpi = (label, value, cls, sub, delta = "") => `<div class="mr-kpi"><span>${label}</span><strong class="${cls || ""}">${value}</strong><small>${sub}${delta}</small></div>`;
    const pv = prevS && prevS.count ? prevS : null;
    const generated = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

    if (!s.count) {
      return `${picker}<div class="mr-empty"><h3>No trades in ${esc(monthName(month))} yet</h3><p>Your report fills in as you log trades this month.${months.length ? " Pick an earlier month to see a full report." : ""}</p>
        ${months.length ? `<button type="button" class="mr-primary" data-goto="${months[0]}">Open ${esc(monthName(months[0]))}</button>` : ""}</div>`;
    }
    return `${picker}
      <section class="mr-doc" data-report>
        <div class="mr-print-head"><strong>Greens Journal</strong><span>Monthly report · ${esc(monthName(month))} · generated ${esc(generated)}</span></div>
        <section class="mr-hero">
          <div class="mr-hero-main"><p>MONTHLY REPORT${month === thisMonth() ? " · MONTH IN PROGRESS" : ""}</p><h2>${esc(monthName(month))}</h2>
            <strong class="mr-big ${tone(s.total)}">${esc(money(s.total))}</strong>
            <span>${ret !== null ? `${ret >= 0 ? "+" : "−"}${Math.abs(ret).toFixed(1)}% on your balance · ` : ""}${s.count} trade${s.count === 1 ? "" : "s"} over ${s.days.length} day${s.days.length === 1 ? "" : "s"}${pv ? ` · ${monthName(prevKey, { month: "short" })}: ${esc(money(pv.total))}` : ""}</span></div>
          <div class="mr-bal"><div><span>Start of month</span><strong>${esc(money(bal.start, false))}</strong></div>
            ${Math.abs(bal.deposits) > 0.004 ? `<div><span>${bal.deposits > 0 ? "Deposited" : "Withdrawn"}</span><strong>${esc(money(bal.deposits))}</strong></div>` : ""}
            <div><span>Trading P&amp;L</span><strong class="${tone(s.total)}">${esc(money(s.total))}</strong></div>
            <div class="end"><span>${month === thisMonth() ? "Balance now" : "End of month"}</span><strong>${esc(money(endBal, false))}</strong></div></div>
        </section>

        <section class="mr-kpis">
          ${kpi("Trades", String(s.count), "", `${s.wins}W · ${s.losses}L${s.count - s.wins - s.losses ? ` · ${s.count - s.wins - s.losses} BE` : ""}`, pv ? deltaHtml(s.count, pv.count, (v) => `${v}`, null) : "")}
          ${kpi("Win rate", pct(s.winRate), "", `${s.wins} of ${s.count} trade${s.count === 1 ? "" : "s"} won`, pv ? deltaHtml(s.winRate, pv.winRate, (v) => `${v.toFixed(0)} pts`) : "")}
          ${kpi("Profit factor", s.pf === null ? (s.wins ? "∞" : "0.00") : s.pf.toFixed(2), s.pf !== null && s.pf >= 1 ? "up" : s.pf !== null ? "down" : "", "Won ÷ lost", pv && s.pf !== null && pv.pf !== null ? deltaHtml(s.pf, pv.pf, (v) => v.toFixed(2)) : "")}
          ${kpi("Avg win vs loss", ratio(s) === null ? "—" : `${ratio(s).toFixed(2)} : 1`, ratio(s) === null ? "" : ratio(s) >= 1 ? "up" : "down", `${esc(money(s.avgW, false))} vs ${esc(money(-s.avgL))}`)}
          ${kpi("Per trade", esc(money(s.expectancy)), tone(s.expectancy), "Average result", pv ? deltaHtml(s.expectancy, pv.expectancy, (v) => money(v, false)) : "")}
          ${kpi("Green days", `${s.green}/${s.days.length}`, s.green >= s.red ? "up" : "down", `${s.red} red day${s.red === 1 ? "" : "s"}`)}
          ${kpi("Best day", s.best && s.best.net > 0 ? esc(money(s.best.net)) : "—", "up", s.best && s.best.net > 0 ? esc(dayLabel(s.best.date)) : "No green day")}
          ${kpi("Worst day", s.worst && s.worst.net < 0 ? esc(money(s.worst.net)) : "—", "down", s.worst && s.worst.net < 0 ? esc(dayLabel(s.worst.date)) : "No red day")}
          ${(() => { const perDay = s.days.length ? s.count / s.days.length : 0; const top = s.days.reduce((b, d) => (!b || d.count > b.count ? d : b), null); const maxT = Number(state.limits?.maxTrades) || 0; const over = maxT ? s.days.filter((d) => d.count > maxT).length : 0;
            return kpi("Trades per day", perDay.toFixed(1), over ? "down" : "", top ? `Most: ${top.count} on ${esc(dateOf(top.date).toLocaleDateString("en-US", { month: "short", day: "numeric" }))}${over ? ` · ${over} day${over === 1 ? "" : "s"} over your ${maxT}` : ""}` : "—", pv && pv.days.length ? deltaHtml(Math.round(perDay * 10) / 10, Math.round((pv.count / pv.days.length) * 10) / 10, (v) => v.toFixed(1), null) : ""); })()}
          ${kpi("Max drawdown", s.maxDD > 0.004 ? esc(money(-s.maxDD)) : "$0.00", s.maxDD > 0.004 ? "down" : "", `Longest streaks: ${s.winStreak}W · ${s.lossStreak}L`)}
        </section>

        <section class="mr-card mr-chart-card">
          <div class="mr-card-head"><div><p>DAY BY DAY</p><h3>Daily P&amp;L and running total</h3></div>
            <div class="mr-legend"><span><i class="lg pos"></i>Green day</span><span><i class="lg neg"></i>Red day</span><span><i class="lg run"></i>Running total</span></div></div>
          <div class="mr-chart" data-chart><div class="mr-tip" hidden></div></div>
        </section>

        ${tk.length ? `<section class="mr-card"><div class="mr-card-head"><div><p>KEY TAKEAWAYS</p><h3>What this month says</h3></div></div>
          <ul class="mr-take">${tk.map((x) => `<li class="${x.t}"><i>${x.t === "good" ? "✓" : "!"}</i><div><strong>${esc(x.h)}</strong><span>${esc(x.d)}</span></div></li>`).join("")}</ul></section>` : ""}

        <section class="mr-card"><div class="mr-card-head"><div><p>DISCIPLINE</p><h3>How you traded, not just what you made</h3></div></div>
          <div class="mr-disc">
            <div><span>Rules followed</span><strong class="${s.rulesPct === null ? "" : s.rulesPct >= 99.5 ? "up" : "down"}">${pct(s.rulesPct)}</strong><small>${pv && pv.rulesPct !== null && s.rulesPct !== null ? `${monthName(prevKey, { month: "short" })}: ${pct(pv.rulesPct)}` : "of trades"}</small></div>
            <div><span>Loss-limit breaks</span><strong class="${!breaks.any ? "" : breaks.daily.length + breaks.perTrade.length + breaks.overtrade.length ? "down" : "up"}">${breaks.any ? breaks.daily.length + breaks.perTrade.length + breaks.overtrade.length : "—"}</strong><small>${breaks.any ? (breaks.cost < -0.004 ? `cost ${esc(money(breaks.cost))}` : "none") : "Set limits on the Calendar"}</small></div>
            <div><span>Mistake tags</span><strong class="${tags.length ? "down" : "up"}">${tags.reduce((a, t) => a + t.n, 0)}</strong><small>${tags.length ? esc(tags.slice(0, 2).map((t) => `${t.k} ${t.n}×`).join(" · ")) : "none tagged"}</small></div>
            <div><span>Checklist complete</span><strong>${ticked.length ? pct((fullTick.length / ticked.length) * 100) : "—"}</strong><small>${ticked.length ? `${ticked.length} trade${ticked.length === 1 ? "" : "s"} ticked` : "no ticks yet"}</small></div>
            <div><span>Weeks reviewed</span><strong class="${reviewed >= tradedWeeks.size ? "up" : ""}">${reviewed}/${tradedWeeks.size}</strong><small>${avgRating ? `avg discipline ${avgRating.toFixed(1)}/5` : "no ratings yet"}</small></div>
            <div><span>Analysis days</span><strong>${analysisDays}</strong><small>${analysisDays ? `of ${s.days.length} trading day${s.days.length === 1 ? "" : "s"}` : "none this month"}</small></div>
          </div>
          ${tags.length ? `<div class="mr-tags">${tags.map((t) => `<span>${esc(t.k)} <b>${t.n}×</b> <em class="${tone(t.p)}">${esc(money(t.p))}</em></span>`).join("")}</div>` : ""}
        </section>

        <section class="mr-grid2">
          ${breakdownHtml("By setup", setups)}
          ${breakdownHtml("By session", sessions)}
          ${breakdownHtml("By weekday", weekdays)}
          ${breakdownHtml("By emotion", emotions)}
        </section>

        <section class="mr-grid2">
          <article class="mr-card"><h4>Best trades</h4>${best3.length ? `<ul class="mr-trades">${tradeRows(best3)}</ul>` : `<p class="mr-muted">No winning trades this month.</p>`}</article>
          <article class="mr-card"><h4>Worst trades</h4>${worst3.length ? `<ul class="mr-trades">${tradeRows(worst3)}</ul>` : `<p class="mr-muted">No losing trades this month.</p>`}</article>
        </section>

        <section class="mr-card"><div class="mr-card-head"><div><p>WEEK BY WEEK</p><h3>Your weeks and review notes</h3></div></div>
          <div class="mr-weeks">${weeksHtml(month, list)}</div></section>

        <p class="mr-foot">Net P&amp;L is after fees. Balance = deposits + every logged trade. Generated ${esc(generated)} from your Greens Journal.</p>
      </section>`;
  }

  /* ---------- render ---------- */
  function render() {
    const wsEl = document.querySelector(".workspace");
    if (!wsEl || currentView !== VIEW) return;
    wsEl.classList.add("report-active");
    let page = wsEl.querySelector(".report-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "report-page";
      page.addEventListener("click", onClick);
      page.addEventListener("change", (e) => { if (e.target.matches("[data-month]")) { month = e.target.value; render(); } });
      wsEl.appendChild(page);
    }
    let body;
    if (state.status === "loading" || state.status === "idle") body = `<div class="wr-loading"><i></i>Building your report…</div>`;
    else if (state.status === "signed-out") body = `<div class="wr-loading">Sign in to see your monthly report.</div>`;
    else if (state.status === "error") body = `<div class="wr-loading bad">Couldn't load your journal: ${esc(state.error)} <button type="button" class="mr-primary" data-reload>Try again</button></div>`;
    else body = reportHtml();
    const canPrint = state.status === "ready" && state.trades.some((t) => String(t.trade_date).startsWith(month));
    page.innerHTML = `<header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Monthly report</h1></div>
      <div class="mr-actions">${canPrint ? `<button type="button" class="mr-print" data-print title="Print, or choose “Save as PDF” as the printer">⎙ Print / Save PDF</button>` : ""}</div></header>
      <div class="goals-content mr-content">${body}</div>`;
    drawChart(page);
  }

  function drawChart(page) {
    const box = page.querySelector("[data-chart]");
    ro?.disconnect();
    if (!box) return;
    const list = state.trades.filter((t) => String(t.trade_date).startsWith(month));
    const s = statsOf(list);
    const tipData = chartTipData(month, s);
    const draw = () => {
      const w = box.clientWidth;
      if (!w || w === box._w) return;
      box._w = w;
      box.querySelector("svg")?.remove();
      box.insertAdjacentHTML("afterbegin", chartSvg(month, s, w));
    };
    draw();
    ro = new ResizeObserver(() => draw());
    ro.observe(box);
    const tip = box.querySelector(".mr-tip");
    box.onpointermove = (e) => {
      const hit = e.target.closest?.(".hit");
      const svg = box.querySelector("svg");
      if (!hit || !svg) return;
      const d = tipData[Number(hit.dataset.i) - 1];
      const cross = svg.querySelector(".cross");
      const cx = Number(hit.getAttribute("x")) + Number(hit.getAttribute("width")) / 2;
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.style.display = "";
      tip.hidden = false;
      tip.innerHTML = `<strong>${esc(dayLabel(d.date))}</strong>${d.day ? `<span>Day <b class="${tone(d.day.net)}">${esc(money(d.day.net))}</b> · ${d.day.count} trade${d.day.count === 1 ? "" : "s"}</span>` : `<span class="mr-muted">No trades</span>`}<span>Month so far <b class="${tone(d.run)}">${esc(money(d.run))}</b></span>`;
      const left = Math.min(Math.max(cx + 12, 8), box.clientWidth - tip.offsetWidth - 8);
      tip.style.left = `${cx + 12 + tip.offsetWidth > box.clientWidth ? cx - tip.offsetWidth - 12 : left}px`;
    };
    box.onpointerleave = () => { tip.hidden = true; const c = box.querySelector(".cross"); if (c) c.style.display = "none"; };
  }

  function onClick(e) {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.matches("[data-step]")) {
      const all = [...new Set([thisMonth(), ...tradedMonths()])].sort().reverse();
      const i = all.indexOf(month) + Number(t.dataset.step);
      if (all[i]) { month = all[i]; render(); }
    } else if (t.matches("[data-goto]")) { month = t.dataset.goto; render(); }
    else if (t.matches("[data-reload]")) load(true);
    else if (t.matches("[data-print]")) printReport();
    else if (t.matches("[data-open-week]")) {
      const ws = t.dataset.openWeek;
      deactivate();
      if (window.greensJournalOpenWeeklyReview) window.greensJournalOpenWeeklyReview(ws);
    }
  }

  function printReport() {
    const old = document.title;
    document.title = `Greens Journal - ${monthName(month)} report`;
    document.documentElement.classList.add("mr-printing");
    const done = () => { document.title = old; document.documentElement.classList.remove("mr-printing"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    const box = document.querySelector(".report-page [data-chart]");
    if (box) { box._w = 0; box.style.width = "700px"; drawChartNow(box); }
    setTimeout(() => { window.print(); if (box) { box.style.width = ""; box._w = 0; drawChartNow(box); } setTimeout(done, 500); }, 60);
  }
  function drawChartNow(box) {
    const list = state.trades.filter((t) => String(t.trade_date).startsWith(month));
    box.querySelector("svg")?.remove();
    box._w = box.clientWidth;
    box.insertAdjacentHTML("afterbegin", chartSvg(month, statsOf(list), box.clientWidth));
  }

  /* ---------- navigation ---------- */
  function deactivate() {
    if (currentView !== VIEW) return;
    currentView = "";
    ro?.disconnect();
    const ws = document.querySelector(".workspace");
    ws?.classList.remove("report-active");
    ws?.querySelector(".report-page")?.remove();
    document.querySelectorAll(".report-nav-button").forEach((b) => b.classList.remove("active"));
  }
  function show() {
    currentView = VIEW;
    document.querySelectorAll(".sidebar nav button").forEach((b) => b.classList.toggle("active", b.classList.contains("report-nav-button")));
    render();
    load();
    document.querySelector(".workspace")?.scrollTo?.(0, 0);
    window.scrollTo(0, 0);
  }
  window.greensJournalOpenMonthlyReport = (key) => { if (key) month = key; show(); };
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 3.75h8l3.75 3.75v11.25a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 18.75V5.25a1.5 1.5 0 0 1 1.5-1.5Z"/><path d="M14.5 3.75V7.5h3.75M8.5 17v-3M12 17v-5.5M15.5 17v-2"/></svg>';
  function installNavigation() {
    const nav = document.querySelector('.sidebar nav[aria-label="Dashboard navigation"]');
    if (!nav) return;
    nav.querySelectorAll("button:not(.report-nav-button)").forEach((b) => {
      if (b.dataset.reportExitBound) return;
      b.dataset.reportExitBound = "true";
      b.addEventListener("click", deactivate, { capture: true });
    });
    if (!nav.querySelector(".report-nav-button")) {
      const b = document.createElement("button");
      b.className = "report-nav-button";
      b.type = "button";
      b.title = "Monthly report";
      b.innerHTML = `<span data-premium-icon="true">${icon}</span> Monthly report`;
      b.addEventListener("click", show);
      const after = nav.querySelector(".review-nav-button") || nav.querySelector(".daily-analysis-nav-button");
      nav.insertBefore(b, after ? after.nextSibling : nav.querySelector(".mobile-signout") || null);
    }
    if (currentView === VIEW) nav.querySelector(".report-nav-button")?.classList.add("active");
  }

  ["gj:trades-changed", "gj:analyses-changed", "gj:checklists-changed"].forEach((ev) => window.addEventListener(ev, () => { state.loadedAt = 0; if (currentView === VIEW) load(true); }));
  let queued = false;
  function sync() {
    installNavigation();
    if (currentView === VIEW && !document.querySelector(".report-page")) render();
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".report-page"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  sync();
})();
