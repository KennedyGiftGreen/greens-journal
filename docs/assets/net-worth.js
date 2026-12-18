/* Greens Journal — Net worth
   A "Net worth" page in the sidebar: what you own minus what you owe.
   - Add accounts once (assets and debts). Update a value whenever you like; every update is kept,
     so you get a net-worth history and each account's change.
   - Your Greens Journal trading account is included automatically from the journal
     (deposits + every logged trade), so you never type it in. You can leave it out.
   - Stored in your account (net_worth_accounts + net_worth_values): every device, and in backups. */
(() => {
  const VIEW = "net-worth";
  const SETUP_SQL = `-- Greens Journal: net worth (run once)
create table if not exists public.net_worth_accounts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null,
  kind text not null check (kind in ('asset', 'liability')),
  category text,
  archived boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.net_worth_values (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  account_id uuid not null references public.net_worth_accounts (id) on delete cascade,
  value numeric not null,
  as_of date not null default current_date,
  note text,
  created_at timestamptz not null default now(),
  unique (account_id, as_of)
);
alter table public.net_worth_accounts enable row level security;
alter table public.net_worth_values enable row level security;
drop policy if exists "Own nw accounts" on public.net_worth_accounts;
drop policy if exists "Own nw values" on public.net_worth_values;
create policy "Own nw accounts" on public.net_worth_accounts for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Own nw values" on public.net_worth_values for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
grant select, insert, update, delete on public.net_worth_accounts, public.net_worth_values to authenticated;`;
  const ASSET_CATS = ["Cash", "Savings", "Investments", "Retirement", "Crypto", "Property", "Vehicle", "Business", "Other"];
  const DEBT_CATS = ["Credit card", "Car loan", "Student loan", "Mortgage", "Personal loan", "Other"];
  const CAT_COLORS = { "Trading": "#10b981", Cash: "#34d399", Savings: "#0ea5e9", Investments: "#6366f1", Retirement: "#8b5cf6", Crypto: "#f59e0b", Property: "#c9a24b", Vehicle: "#64748b", Business: "#14b8a6", Other: "#94a3b8" };

  const client = () => window.greensJournalSupabase;
  let currentView = "";
  let state = { status: "idle", accounts: [], values: [], trades: [], cash: [], userId: "", includeTrading: true, error: "" };
  let ui = { adding: false, updating: "", history: "", editing: "", range: "all", busy: false, msg: "" };
  let ro = null;

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = false) => { const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" }); return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s; };
  const shortMoney = (v) => { const a = Math.abs(v); const s = a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : a >= 1000 ? `$${(a / 1000).toFixed(a >= 10000 ? 0 : 1)}k` : `$${Math.round(a)}`; return v < -0.004 ? `−${s}` : s; };
  const tone = (v) => (v > 0.004 ? "up" : v < -0.004 ? "down" : "");
  const pad = (n) => String(n).padStart(2, "0");
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => isoOf(new Date());
  const dateOf = (iso) => new Date(`${iso}T12:00:00`);
  const shortDate = (iso) => dateOf(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: dateOf(iso).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  const daysAgo = (iso) => Math.round((dateOf(today()) - dateOf(iso)) / 864e5);
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };
  const missing = (e) => e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(e.message || ""));
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const cashSign = (c) => (/withdraw|payout|out/i.test(c.type || "") ? -1 : 1) * Math.abs(Number(c.amount) || 0);

  /* ---------- data ---------- */
  async function load() {
    if (!client()) return;
    if (state.status !== "ready") { state.status = "loading"; render(); }
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { state.status = "signed-out"; render(); return; }
      state.userId = sess.session.user.id;
      const pref = sess.session.user.user_metadata?.gj_networth;
      state.includeTrading = pref?.includeTrading !== false;
      const [ac, vl, tr, ct] = await Promise.all([
        client().from("net_worth_accounts").select("*").order("created_at").limit(1000),
        client().from("net_worth_values").select("id,account_id,value,as_of,note").order("as_of").limit(20000),
        client().from("trades").select("trade_date,pnl,fees").order("trade_date").limit(10000),
        client().from("capital_transactions").select("entry_date,type,amount").order("entry_date").limit(5000),
      ]);
      if (ac.error) { if (missing(ac.error)) { state.status = "setup"; render(); return; } throw ac.error; }
      if (vl.error) { if (missing(vl.error)) { state.status = "setup"; render(); return; } throw vl.error; }
      state.accounts = ac.data || [];
      state.values = (vl.data || []).map((v) => ({ ...v, value: Number(v.value) || 0 }));
      state.trades = tr.data || [];
      state.cash = ct.data || [];
      state.status = "ready";
    } catch (e) { state.status = "error"; state.error = e.message || String(e); }
    render();
  }

  /* ---------- numbers ---------- */
  function tradingAt(d) {
    let b = 0;
    for (const c of state.cash) if (c.entry_date <= d) b += cashSign(c);
    for (const t of state.trades) if (t.trade_date <= d) b += net(t);
    return b;
  }
  const hasTrading = () => state.includeTrading && (state.cash.length || state.trades.length);
  function valuesOf(id) { return state.values.filter((v) => v.account_id === id).sort((a, b) => a.as_of.localeCompare(b.as_of)); }
  function valueAt(id, d) { let v = null; for (const x of valuesOf(id)) { if (x.as_of <= d) v = x.value; else break; } return v; }
  function totalsAt(d) {
    let assets = 0, debts = 0;
    for (const a of state.accounts) {
      if (a.archived) continue;
      const v = valueAt(a.id, d);
      if (v === null) continue;
      if (a.kind === "liability") debts += Math.abs(v); else assets += v;
    }
    if (hasTrading()) assets += tradingAt(d);
    return { assets, debts, net: assets - debts };
  }
  function history() {
    const dates = new Set(state.values.map((v) => v.as_of));
    if (hasTrading()) { state.cash.forEach((c) => dates.add(c.entry_date)); state.trades.forEach((t) => dates.add(t.trade_date)); }
    const sorted = [...dates].filter((d) => d <= today()).sort();
    if (!sorted.length) return [];
    // add month ends so the line is evenly drawn
    const first = dateOf(sorted[0]);
    for (let y = first.getFullYear(), m = first.getMonth(); ; m++) {
      if (m > 11) { m = 0; y++; }
      const end = isoOf(new Date(y, m + 1, 0, 12));
      if (end >= today()) break;
      dates.add(end);
    }
    dates.add(today());
    return [...dates].filter((d) => d >= sorted[0] && d <= today()).sort().map((d) => ({ d, ...totalsAt(d) }));
  }

  /* ---------- chart ---------- */
  function chartSvg(pts, width) {
    const W = Math.max(280, Math.round(width)), H = 220, padL = 62, padR = 16, padT = 14, padB = 28;
    if (pts.length < 2) return `<div class="nw-chart-empty">Update your accounts over time and your net-worth line appears here.</div>`;
    const t0 = dateOf(pts[0].d).getTime(), t1 = dateOf(pts[pts.length - 1].d).getTime() || t0 + 1;
    const vals = [0, ...pts.map((p) => p.net)];
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (hi - lo < 1) { hi += 1; lo -= 1; }
    const span = hi - lo; hi += span * 0.08; lo -= lo < 0 ? span * 0.08 : 0;
    const x = (d) => padL + ((dateOf(d).getTime() - t0) / Math.max(1, t1 - t0)) * (W - padL - padR);
    const y = (v) => padT + ((hi - v) / (hi - lo)) * (H - padT - padB);
    const step = (() => { const raw = (hi - lo) / 4; const p = 10 ** Math.floor(Math.log10(raw)); return [1, 2, 2.5, 5, 10].map((m) => m * p).find((m) => m >= raw) || raw; })();
    const ticks = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const grid = ticks.map((v) => `<line x1="${padL}" x2="${W - padR}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="${Math.abs(v) < 1e-9 ? "zero" : "grid"}"/><text x="${padL - 8}" y="${(y(v) + 3.5).toFixed(1)}" text-anchor="end">${esc(shortMoney(v))}</text>`).join("");
    const months = [];
    const a = dateOf(pts[0].d), b = dateOf(pts[pts.length - 1].d);
    const nMonths = (b.getFullYear() - a.getFullYear()) * 12 + b.getMonth() - a.getMonth();
    const every = nMonths > 18 ? 3 : nMonths > 8 ? 2 : 1;
    for (let yy = a.getFullYear(), m = a.getMonth() + 1, i = 0; ; m++, i++) { if (m > 11) { m = 0; yy++; } const d = isoOf(new Date(yy, m, 1, 12)); if (d > pts[pts.length - 1].d) break; if (i % every === 0) months.push(d); }
    const xl = months.map((d) => `<text x="${x(d).toFixed(1)}" y="${H - 9}" text-anchor="middle">${dateOf(d).toLocaleDateString("en-US", { month: "short", year: dateOf(d).getMonth() === 0 ? "2-digit" : undefined })}</text>`).join("");
    let line = "";
    pts.forEach((p, i) => { line += i ? `L${x(p.d).toFixed(1)},${y(pts[i - 1].net).toFixed(1)}L${x(p.d).toFixed(1)},${y(p.net).toFixed(1)}` : `M${x(p.d).toFixed(1)},${y(p.net).toFixed(1)}`; });
    const area = `${line}L${x(pts[pts.length - 1].d).toFixed(1)},${y(Math.max(lo, 0)).toFixed(1)}L${x(pts[0].d).toFixed(1)},${y(Math.max(lo, 0)).toFixed(1)}Z`;
    const last = pts[pts.length - 1];
    return `<svg class="nw-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Net worth over time">
      <defs><linearGradient id="nwfill" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#10b981" stop-opacity=".28"/><stop offset="1" stop-color="#10b981" stop-opacity="0"/></linearGradient></defs>
      <g class="axis">${grid}${xl}</g><path class="area" d="${area}" fill="url(#nwfill)"/><path class="line" d="${line}"/>
      <circle class="end" cx="${x(last.d).toFixed(1)}" cy="${y(last.net).toFixed(1)}" r="4.5"/>
      <line class="cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" style="display:none"/><circle class="hov" r="4.5" style="display:none"/>
      <rect class="hit" x="${padL}" y="${padT}" width="${W - padL - padR}" height="${H - padT - padB}" data-t0="${t0}" data-t1="${t1}" data-pl="${padL}" data-w="${W - padL - padR}" data-lo="${lo}" data-hi="${hi}" data-pt="${padT}" data-ph="${H - padT - padB}"/></svg>`;
  }

  /* ---------- page ---------- */
  function rangeFilter(pts) {
    if (ui.range === "all" || !pts.length) return pts;
    const from = new Date(); from.setMonth(from.getMonth() - (ui.range === "1y" ? 12 : 6));
    const f = isoOf(from);
    const inside = pts.filter((p) => p.d >= f);
    const before = pts.filter((p) => p.d < f).pop();
    return before ? [{ ...before, d: f }, ...inside] : inside;
  }
  function rowHtml(a) {
    const vs = valuesOf(a.id), last = vs[vs.length - 1], prev = vs[vs.length - 2];
    const v = last ? last.value : 0;
    const debt = a.kind === "liability";
    const change = last && prev ? last.value - prev.value : null;
    const stale = last && daysAgo(last.as_of) > 35;
    const goodChange = change === null ? "" : (debt ? change < 0 : change > 0) ? "up" : change === 0 ? "" : "down";
    return `<li class="nw-row ${a.archived ? "archived" : ""}" data-acc="${a.id}">
      <div class="nw-row-main">
        <i class="nw-dot" style="background:${debt ? "var(--red)" : CAT_COLORS[a.category] || CAT_COLORS.Other}"></i>
        <div class="nw-name"><strong>${esc(a.name)}</strong><small>${esc(a.category || (debt ? "Debt" : "Asset"))}${last ? ` · updated ${daysAgo(last.as_of) === 0 ? "today" : `${shortDate(last.as_of)}`}` : " · no value yet"}${stale ? ` <em class="nw-stale" title="Not updated for over a month">update due</em>` : ""}</small></div>
        <div class="nw-val"><b class="${debt ? "down" : ""}">${debt && v ? "−" : ""}${esc(money(Math.abs(v)))}</b>${change !== null ? `<small class="${goodChange}">${change > 0 ? "▲" : change < 0 ? "▼" : ""} ${esc(money(Math.abs(change)))}</small>` : ""}</div>
        <div class="nw-actions"><button type="button" class="nw-btn primary" data-update="${a.id}">Update</button><button type="button" class="nw-btn" data-hist="${a.id}" aria-expanded="${ui.history === a.id}" title="${vs.length} saved value${vs.length === 1 ? "" : "s"}">History</button><button type="button" class="nw-btn" data-edit="${a.id}" title="Edit account">✎</button></div>
      </div>
      ${ui.updating === a.id ? `<form class="nw-inline" data-save-value="${a.id}"><label>New ${debt ? "balance owed" : "value"}<span class="nw-money"><i>$</i><input type="text" inputmode="decimal" name="value" value="${last ? Math.abs(last.value) : ""}" required></span></label><label>As of<input type="date" name="as_of" value="${today()}" max="${today()}" required></label><label class="grow">Note<input type="text" name="note" placeholder="Optional"></label><button type="submit" class="nw-btn primary">Save</button><button type="button" class="nw-btn" data-cancel>Cancel</button></form>` : ""}
      ${ui.editing === a.id ? `<form class="nw-inline" data-save-acc="${a.id}"><label class="grow">Name<input type="text" name="name" value="${esc(a.name)}" required></label><label>Category<select name="category">${(debt ? DEBT_CATS : ASSET_CATS).map((c) => `<option ${c === a.category ? "selected" : ""}>${c}</option>`).join("")}</select></label><button type="submit" class="nw-btn primary">Save</button><button type="button" class="nw-btn" data-archive="${a.id}">${a.archived ? "Unhide" : "Hide"}</button><button type="button" class="nw-btn danger" data-del-acc="${a.id}">Delete</button><button type="button" class="nw-btn" data-cancel>Cancel</button></form>` : ""}
      ${ui.history === a.id ? `<ul class="nw-hist">${vs.length ? [...vs].reverse().map((x, i, arr) => { const p = arr[i + 1]; const ch = p ? x.value - p.value : null; return `<li><span>${esc(shortDate(x.as_of))}</span><b>${debt && x.value ? "−" : ""}${esc(money(Math.abs(x.value)))}</b><small class="${ch === null ? "" : (debt ? ch < 0 : ch > 0) ? "up" : ch ? "down" : ""}">${ch === null ? "first value" : `${ch > 0 ? "▲" : ch < 0 ? "▼" : ""} ${esc(money(Math.abs(ch)))}`}</small><em>${esc(x.note || "")}</em><button type="button" class="nw-x" data-del-val="${x.id}" aria-label="Delete this value">×</button></li>`; }).join("") : `<li class="nw-muted">No values yet.</li>`}</ul>` : ""}
    </li>`;
  }
  function addFormHtml() {
    return `<form class="nw-card nw-add" data-add-form>
      <div class="nw-card-head"><div><p>NEW ACCOUNT</p><h3>Add something you own or owe</h3></div></div>
      <div class="nw-kind" role="radiogroup" aria-label="Type"><label><input type="radio" name="kind" value="asset" checked><span>I own it <small>bank, savings, investments, crypto, car…</small></span></label><label><input type="radio" name="kind" value="liability"><span>I owe it <small>credit card, loan, mortgage…</small></span></label></div>
      <div class="nw-add-grid">
        <label class="grow">Name<input type="text" name="name" placeholder="e.g. Chase checking" required></label>
        <label>Category<select name="category" data-cat>${ASSET_CATS.map((c) => `<option>${c}</option>`).join("")}</select></label>
        <label><span data-val-label>Current value</span><span class="nw-money"><i>$</i><input type="text" inputmode="decimal" name="value" placeholder="0.00" required></span></label>
        <label>As of<input type="date" name="as_of" value="${today()}" max="${today()}" required></label>
      </div>
      <div class="nw-add-foot"><span class="nw-msg">${esc(ui.msg)}</span><button type="button" class="nw-btn" data-cancel>Cancel</button><button type="submit" class="nw-btn primary">Add account</button></div>
    </form>`;
  }
  function pageHtml() {
    const now = totalsAt(today());
    const pts = history();
    const ago = (days) => { const d = new Date(); d.setDate(d.getDate() - days); const iso = isoOf(d); return pts.length && pts[0].d <= iso ? totalsAt(iso) : null; };
    const m1 = ago(30), y1 = ago(365);
    const first = pts[0];
    const assets = state.accounts.filter((a) => a.kind !== "liability"), debts = state.accounts.filter((a) => a.kind === "liability");
    const tBal = hasTrading() ? tradingAt(today()) : 0;
    // allocation by category
    const cats = new Map();
    if (hasTrading()) cats.set("Trading", tBal);
    for (const a of assets) { if (a.archived) continue; const v = valueAt(a.id, today()); if (v) cats.set(a.category || "Other", (cats.get(a.category || "Other") || 0) + v); }
    const catList = [...cats.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
    const catTotal = catList.reduce((s, [, v]) => s + v, 0);
    const empty = !state.accounts.length;
    const ch = (o, label) => o ? `<div><span>${label}</span><strong class="${tone(now.net - o.net)}">${esc(money(now.net - o.net, true))}</strong></div>` : "";
    const tradingRow = (state.cash.length || state.trades.length) ? `<li class="nw-row nw-trading ${state.includeTrading ? "" : "archived"}">
        <div class="nw-row-main"><i class="nw-dot" style="background:${CAT_COLORS.Trading}"></i>
          <div class="nw-name"><strong>Greens Journal trading account</strong><small>Trading · live from your journal (deposits + every trade)</small></div>
          <div class="nw-val"><b>${esc(money(tradingAt(today())))}</b></div>
          <div class="nw-actions"><label class="nw-switch" title="Count it in your net worth"><input type="checkbox" data-include ${state.includeTrading ? "checked" : ""}><span></span>Include</label></div></div></li>` : "";
    return `
      <section class="nw-hero">
        <div class="nw-hero-main"><p>NET WORTH · ${esc(dateOf(today()).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }))}</p>
          <strong class="nw-big ${now.net < -0.004 ? "down" : ""}">${esc(money(now.net))}</strong>
          <div class="nw-changes">${ch(m1, "Last 30 days")}${ch(y1, "Last 12 months")}${first && first.d < today() ? `<div><span>Since ${esc(shortDate(first.d))}</span><strong class="${tone(now.net - first.net)}">${esc(money(now.net - first.net, true))}</strong></div>` : ""}</div></div>
        <div class="nw-split"><div><span>What you own</span><strong>${esc(money(now.assets))}</strong></div><div><span>What you owe</span><strong class="debt">${now.debts ? "−" : ""}${esc(money(now.debts))}</strong></div>
          ${now.assets > 0 ? `<div class="nw-ratio"><i style="width:${Math.min(100, (now.debts / now.assets) * 100).toFixed(1)}%"></i></div><small>${now.debts ? `Debts are ${((now.debts / now.assets) * 100).toFixed(0)}% of what you own` : "No debts recorded"}</small>` : ""}</div>
      </section>

      ${empty ? `<section class="nw-card nw-start"><h3>Start with what you have today</h3><p>Add each bank account, savings, investment or crypto account, anything valuable like a car, and any debts. A rough number is fine; you can update it any time.${hasTrading() ? " Your trading account is already counted from your journal." : ""}</p></section>` : ""}

      <section class="nw-card"><div class="nw-card-head"><div><p>OVER TIME</p><h3>Your net worth</h3></div>
        <div class="nw-tabs" role="group" aria-label="Range">${[["6m", "6M"], ["1y", "1Y"], ["all", "All"]].map(([k, l]) => `<button type="button" data-range="${k}" aria-pressed="${ui.range === k}">${l}</button>`).join("")}</div></div>
        <div class="nw-chart" data-chart><div class="nw-tip" hidden></div></div></section>

      ${catList.length > 1 ? `<section class="nw-card"><div class="nw-card-head"><div><p>WHAT YOU OWN</p><h3>Where your money is</h3></div></div>
        <div class="nw-alloc">${catList.map(([k, v]) => `<i style="width:${((v / catTotal) * 100).toFixed(2)}%;background:${CAT_COLORS[k] || CAT_COLORS.Other}" title="${esc(k)} ${esc(money(v))}"></i>`).join("")}</div>
        <ul class="nw-legend">${catList.map(([k, v]) => `<li><i style="background:${CAT_COLORS[k] || CAT_COLORS.Other}"></i>${esc(k)}<b>${esc(money(v))}</b><small>${((v / catTotal) * 100).toFixed(0)}%</small></li>`).join("")}</ul></section>` : ""}

      ${ui.adding ? addFormHtml() : ""}

      <section class="nw-grid">
        <article class="nw-card"><div class="nw-card-head"><div><p>ASSETS</p><h3>What you own</h3></div><b class="nw-sum">${esc(money(now.assets))}</b></div>
          <ul class="nw-list">${tradingRow}${assets.map(rowHtml).join("")}</ul>${!assets.length ? `<p class="nw-muted">No accounts yet.</p>` : ""}
          <button type="button" class="nw-addbtn" data-add="asset">+ Add an asset</button></article>
        <article class="nw-card"><div class="nw-card-head"><div><p>DEBTS</p><h3>What you owe</h3></div><b class="nw-sum down">${now.debts ? "−" : ""}${esc(money(now.debts))}</b></div>
          <ul class="nw-list">${debts.map(rowHtml).join("")}</ul>${!debts.length ? `<p class="nw-muted">No debts added. If you have a credit card balance or a loan, add it so your net worth is accurate.</p>` : ""}
          <button type="button" class="nw-addbtn" data-add="liability">+ Add a debt</button></article>
      </section>
      <p class="nw-foot">Net worth = everything you own − everything you owe, using each account's latest value on or before each date. Update your accounts once a month to keep the line accurate.</p>`;
  }
  function setupHtml() {
    return `<div class="tp-setupbox"><h3>One-time setup</h3><p>Net worth needs two new tables in your database. Open the Supabase SQL editor, paste this and press Run. It only adds new empty tables.</p><pre>${esc(SETUP_SQL)}</pre>
      <div class="tp-setup-actions"><button type="button" class="mr-primary" data-copy>Copy SQL</button><button type="button" class="nw-btn" data-recheck>I've run it, check again</button></div></div>`;
  }

  function render() {
    const wsEl = document.querySelector(".workspace");
    if (!wsEl || currentView !== VIEW) return;
    wsEl.classList.add("nw-active");
    let page = wsEl.querySelector(".nw-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "nw-page";
      page.addEventListener("click", onClick);
      page.addEventListener("submit", onSubmit);
      page.addEventListener("change", onChange);
      wsEl.appendChild(page);
    }
    const y = window.scrollY;
    let body;
    if (state.status === "loading" || state.status === "idle") body = `<div class="wr-loading"><i></i>Loading your net worth…</div>`;
    else if (state.status === "signed-out") body = `<div class="wr-loading">Sign in to see your net worth.</div>`;
    else if (state.status === "error") body = `<div class="wr-loading bad">Couldn't load: ${esc(state.error)} <button type="button" class="nw-btn" data-recheck>Try again</button></div>`;
    else if (state.status === "setup") body = setupHtml();
    else body = pageHtml();
    page.innerHTML = `<header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Net worth</h1></div>${state.status === "ready" ? `<div class="mr-actions"><button type="button" class="mr-print nw-top-add" data-add="asset">+ Add account</button></div>` : ""}</header>
      <div class="goals-content nw-content">${body}</div>`;
    window.scrollTo(0, y);
    drawChart(page);
    const focus = page.querySelector(".nw-inline input[name=value], .nw-inline input[name=name], [data-add-form] input[name=name]");
    if (focus && (ui.updating || ui.editing || ui.adding)) focus.focus({ preventScroll: false });
  }
  function drawChart(page) {
    const box = page.querySelector("[data-chart]");
    ro?.disconnect();
    if (!box) return;
    const pts = rangeFilter(history());
    const draw = () => { const w = box.clientWidth; if (!w || w === box._w) return; box._w = w; box.querySelector("svg, .nw-chart-empty")?.remove(); box.insertAdjacentHTML("afterbegin", chartSvg(pts, w)); };
    draw();
    ro = new ResizeObserver(draw); ro.observe(box);
    const tip = box.querySelector(".nw-tip");
    box.onpointermove = (e) => {
      const hit = e.target.closest?.(".hit"); const svg = box.querySelector("svg");
      if (!hit || !svg || pts.length < 2) return;
      const r = svg.getBoundingClientRect(); const px = e.clientX - r.left;
      const pl = +hit.dataset.pl, w = +hit.dataset.w, t0 = +hit.dataset.t0, t1 = +hit.dataset.t1;
      const t = t0 + Math.min(1, Math.max(0, (px - pl) / w)) * (t1 - t0);
      let p = pts[0]; for (const q of pts) { if (dateOf(q.d).getTime() <= t) p = q; else break; }
      const cx = pl + ((dateOf(p.d).getTime() - t0) / Math.max(1, t1 - t0)) * w;
      const lo = +hit.dataset.lo, hi = +hit.dataset.hi, pt = +hit.dataset.pt, ph = +hit.dataset.ph;
      const cy = pt + ((hi - p.net) / (hi - lo)) * ph;
      const cross = svg.querySelector(".cross"), hov = svg.querySelector(".hov");
      cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.style.display = "";
      hov.setAttribute("cx", cx); hov.setAttribute("cy", cy); hov.style.display = "";
      tip.hidden = false;
      tip.innerHTML = `<strong>${esc(dateOf(p.d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }))}</strong><span>Net worth <b>${esc(money(p.net))}</b></span><span>Own ${esc(money(p.assets))} · Owe ${esc(money(p.debts))}</span>`;
      tip.style.left = `${px + 12 + tip.offsetWidth > box.clientWidth ? px - tip.offsetWidth - 12 : px + 12}px`;
    };
    box.onpointerleave = () => { tip.hidden = true; box.querySelectorAll(".cross, .hov").forEach((el) => { el.style.display = "none"; }); };
  }

  /* ---------- actions ---------- */
  async function act(fn) {
    if (ui.busy) return;
    ui.busy = true;
    try { await fn(); ui.msg = ""; } catch (e) { ui.msg = e.message || String(e); alert(`Couldn't save: ${ui.msg}`); }
    ui.busy = false;
    await load();
  }
  function onChange(e) {
    const t = e.target;
    if (t.matches("[data-add-form] input[name=kind]")) {
      const f = t.closest("form"), debt = t.value === "liability";
      f.querySelector("[data-cat]").innerHTML = (debt ? DEBT_CATS : ASSET_CATS).map((c) => `<option>${c}</option>`).join("");
      f.querySelector("[data-val-label]").textContent = debt ? "Balance owed" : "Current value";
      f.querySelector("input[name=name]").placeholder = debt ? "e.g. Capital One card" : "e.g. Chase checking";
    }
    if (t.matches("[data-include]")) {
      state.includeTrading = t.checked;
      render();
      client().auth.updateUser({ data: { gj_networth: { includeTrading: t.checked } } }).catch(() => {});
    }
  }
  function onSubmit(e) {
    e.preventDefault();
    const f = e.target, fd = new FormData(f);
    if (f.matches("[data-add-form]")) {
      const v = num(fd.get("value")), name = String(fd.get("name") || "").trim(), kind = fd.get("kind");
      if (!name || v === null) return;
      act(async () => {
        const { data, error } = await client().from("net_worth_accounts").insert({ user_id: state.userId, name, kind, category: fd.get("category") }).select("id").single();
        if (error) throw error;
        const r = await client().from("net_worth_values").insert({ user_id: state.userId, account_id: data.id, value: kind === "liability" ? Math.abs(v) : v, as_of: fd.get("as_of") || today() });
        if (r.error) throw r.error;
        ui.adding = false;
      });
    }
    if (f.matches("[data-save-value]")) {
      const id = f.dataset.saveValue, a = state.accounts.find((x) => x.id === id), v = num(fd.get("value"));
      if (v === null) return;
      act(async () => {
        const { error } = await client().from("net_worth_values").upsert({ user_id: state.userId, account_id: id, value: a?.kind === "liability" ? Math.abs(v) : v, as_of: fd.get("as_of") || today(), note: String(fd.get("note") || "").trim() || null }, { onConflict: "account_id,as_of" });
        if (error) throw error;
        ui.updating = "";
      });
    }
    if (f.matches("[data-save-acc]")) {
      const id = f.dataset.saveAcc;
      act(async () => {
        const { error } = await client().from("net_worth_accounts").update({ name: String(fd.get("name") || "").trim(), category: fd.get("category"), updated_at: new Date().toISOString() }).eq("id", id);
        if (error) throw error;
        ui.editing = "";
      });
    }
  }
  function onClick(e) {
    const t = e.target.closest("button");
    if (!t) return;
    if (t.matches("[data-add]")) {
      ui.adding = true; ui.updating = ui.editing = ""; render();
      if (t.dataset.add === "liability") { const r = document.querySelector('[data-add-form] input[value="liability"]'); if (r) { r.checked = true; r.dispatchEvent(new Event("change", { bubbles: true })); } }
      document.querySelector("[data-add-form]")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (t.matches("[data-cancel]")) { ui.adding = false; ui.updating = ui.editing = ""; render(); return; }
    if (t.matches("[data-update]")) { ui.updating = ui.updating === t.dataset.update ? "" : t.dataset.update; ui.editing = ""; render(); return; }
    if (t.matches("[data-edit]")) { ui.editing = ui.editing === t.dataset.edit ? "" : t.dataset.edit; ui.updating = ""; render(); return; }
    if (t.matches("[data-hist]")) { ui.history = ui.history === t.dataset.hist ? "" : t.dataset.hist; render(); return; }
    if (t.matches("[data-range]")) { ui.range = t.dataset.range; render(); return; }
    if (t.matches("[data-archive]")) {
      const a = state.accounts.find((x) => x.id === t.dataset.archive);
      act(async () => { const { error } = await client().from("net_worth_accounts").update({ archived: !a.archived }).eq("id", a.id); if (error) throw error; ui.editing = ""; });
      return;
    }
    if (t.matches("[data-del-acc]")) {
      const a = state.accounts.find((x) => x.id === t.dataset.delAcc);
      if (!confirm(`Delete “${a.name}” and all ${valuesOf(a.id).length} of its saved values? This can't be undone.\n\nTip: “Hide” keeps its history but stops counting it.`)) return;
      act(async () => { const { error } = await client().from("net_worth_accounts").delete().eq("id", a.id); if (error) throw error; ui.editing = ""; });
      return;
    }
    if (t.matches("[data-del-val]")) {
      if (!confirm("Delete this saved value?")) return;
      act(async () => { const { error } = await client().from("net_worth_values").delete().eq("id", t.dataset.delVal); if (error) throw error; });
      return;
    }
    if (t.matches("[data-copy]")) { navigator.clipboard?.writeText(SETUP_SQL).then(() => { t.textContent = "Copied ✓"; }); return; }
    if (t.matches("[data-recheck]")) { state.status = "idle"; load(); }
  }

  /* ---------- navigation ---------- */
  function deactivate() {
    if (currentView !== VIEW) return;
    currentView = "";
    ro?.disconnect();
    const ws = document.querySelector(".workspace");
    ws?.classList.remove("nw-active");
    ws?.querySelector(".nw-page")?.remove();
    document.querySelectorAll(".networth-nav-button").forEach((b) => b.classList.remove("active"));
  }
  function show() {
    currentView = VIEW;
    ui = { ...ui, adding: false, updating: "", editing: "", history: "" };
    document.querySelectorAll(".sidebar nav button").forEach((b) => b.classList.toggle("active", b.classList.contains("networth-nav-button")));
    render();
    load();
    window.scrollTo(0, 0);
  }
  window.greensJournalOpenNetWorth = show;
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h16"/><path d="M6 20V11M10 20V7M14 20V12M18 20V5"/></svg>';
  function installNavigation() {
    const nav = document.querySelector('.sidebar nav[aria-label="Dashboard navigation"]');
    if (!nav) return;
    nav.querySelectorAll("button:not(.networth-nav-button)").forEach((b) => {
      if (b.dataset.nwExitBound) return;
      b.dataset.nwExitBound = "true";
      b.addEventListener("click", deactivate, { capture: true });
    });
    if (!nav.querySelector(".networth-nav-button")) {
      const b = document.createElement("button");
      b.className = "networth-nav-button";
      b.type = "button";
      b.title = "Net worth";
      b.innerHTML = `<span data-premium-icon="true">${icon}</span> Net worth`;
      b.addEventListener("click", show);
      const capital = [...nav.querySelectorAll("button")].find((x) => /^capital$/i.test(x.textContent.trim()));
      nav.insertBefore(b, capital ? capital.nextSibling : nav.querySelector(".goals-nav-button") || null);
    }
    if (currentView === VIEW) nav.querySelector(".networth-nav-button")?.classList.add("active");
  }
  window.addEventListener("gj:trades-changed", () => { if (currentView === VIEW) load(); });

  let queued = false;
  function sync() {
    installNavigation();
    if (currentView === VIEW && !document.querySelector(".nw-page")) render();
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".nw-page"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  sync();
})();
