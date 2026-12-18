/* Greens Journal — Trading plan
   A "Trading plan" page in the sidebar where you write down how you trade:
   why and goals, markets and sessions, your setups (playbook), risk, routine and hard rules.
   - Saves as you type to your account (trading_plans table), so it's on every device and in backups.
   - Loss limits and checklist rules are shown from the same settings the rest of the journal
     uses (Edit opens the same editors), so there is only ever one copy of each.
   - "Plan check" compares your real trades with the plan: trades inside vs outside it, and the cost. */
(() => {
  const VIEW = "trading-plan";
  const TABLE = "trading_plans";
  const SETUP_SQL = `-- Greens Journal: trading plan (run once)
create table if not exists public.trading_plans (
  id uuid primary key default auth.uid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  content jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);
alter table public.trading_plans enable row level security;
drop policy if exists "Own plan: read" on public.trading_plans;
drop policy if exists "Own plan: add" on public.trading_plans;
drop policy if exists "Own plan: edit" on public.trading_plans;
drop policy if exists "Own plan: delete" on public.trading_plans;
create policy "Own plan: read" on public.trading_plans for select using (auth.uid() = user_id);
create policy "Own plan: add" on public.trading_plans for insert with check (auth.uid() = user_id);
create policy "Own plan: edit" on public.trading_plans for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Own plan: delete" on public.trading_plans for delete using (auth.uid() = user_id);
grant select, insert, update, delete on public.trading_plans to authenticated;`;

  const client = () => window.greensJournalSupabase;
  let currentView = "";
  let state = { status: "idle", plan: null, saved: false, trades: [], meta: {}, userId: "", error: "", updatedAt: "" };
  let saveTimer = null, saveState = "", checkRange = "month";

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v) => { const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" }); return v < -0.004 ? `−${s}` : v > 0.004 ? `+${s}` : s; };
  const tone = (v) => (v > 0.004 ? "up" : v < -0.004 ? "down" : "");
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const norm = (s) => String(s || "").trim().toLowerCase();
  const pad = (n) => String(n).padStart(2, "0");
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const missing = (e) => e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(e.message || ""));
  const most = (list, key) => { const m = new Map(); list.forEach((t) => { const k = String(t[key] || "").trim(); if (k) m.set(k, (m.get(k) || 0) + 1); }); return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k); };

  function template(trades) {
    const setups = most(trades, "setup").filter((s) => norm(s) !== "other").slice(0, 3);
    const sessions = most(trades, "session").slice(0, 2);
    const markets = most(trades, "symbol").slice(0, 3);
    return {
      why: "", goals: "",
      markets: markets.join(", "), days: "Monday – Friday",
      sessions: (sessions.length ? sessions : ["New York AM"]).map((name) => ({ name, window: "" })),
      setups: (setups.length ? setups : ["My A+ setup"]).map((name) => ({ name, context: "", entry: "", stop: "", target: "", manage: "", avoid: "" })),
      sizing: "", maxContracts: "",
      routine: { pre: "", during: "", post: "" },
      hardRules: ["Stop for the day after 2 losses in a row", "No trading in the first 5 minutes after a news release", "Never move my stop further away"],
    };
  }
  function fill(p) {
    const t = template([]);
    p = { ...t, ...(p || {}) };
    p.routine = { ...t.routine, ...(p.routine || {}) };
    p.sessions = Array.isArray(p.sessions) ? p.sessions : [];
    p.setups = Array.isArray(p.setups) ? p.setups : [];
    p.hardRules = Array.isArray(p.hardRules) ? p.hardRules : [];
    return p;
  }

  /* ---------- data ---------- */
  async function load() {
    if (!client()) return;
    if (state.status !== "ready") { state.status = "loading"; render(); }
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { state.status = "signed-out"; render(); return; }
      state.userId = sess.session.user.id;
      state.meta = sess.session.user.user_metadata || {};
      const [pl, tr] = await Promise.all([
        client().from(TABLE).select("content,updated_at").eq("user_id", state.userId).limit(1),
        client().from("trades").select("id,trade_date,pnl,fees,setup,session,symbol,rules_followed").order("trade_date").limit(10000),
      ]);
      state.trades = tr.error ? [] : tr.data || [];
      if (pl.error) {
        if (missing(pl.error)) { state.status = "setup"; render(); return; }
        throw pl.error;
      }
      const row = pl.data?.[0];
      if (!state.plan || !saveTimer) {
        // a row can exist with only year-in-review notes: then start from the draft built from your trades
        state.plan = row ? fill(row.content?.setups ? row.content : { ...template(state.trades), ...(row.content || {}) }) : template(state.trades);
        state.saved = !!row;
        state.updatedAt = row?.updated_at || "";
      }
      state.status = "ready";
    } catch (e) {
      state.status = "error";
      state.error = e.message || String(e);
    }
    render();
  }
  async function refreshMeta() {
    try { const { data } = await client().auth.getSession(); state.meta = data?.session?.user?.user_metadata || state.meta; } catch { /* ignore */ }
    if (currentView === VIEW) render();
  }
  function queueSave() {
    clearTimeout(saveTimer);
    saveState = "pending"; status();
    saveTimer = setTimeout(save, 700);
  }
  async function save() {
    clearTimeout(saveTimer); saveTimer = null;
    if (!state.plan || !state.userId) return;
    saveState = "saving"; status();
    const now = new Date().toISOString();
    const { error } = await client().from(TABLE).upsert({ id: state.userId, user_id: state.userId, content: state.plan, updated_at: now }, { onConflict: "id" });
    if (error) { saveState = `error:${error.message}`; status(); return; }
    state.saved = true; state.updatedAt = now; saveState = "saved"; status();
  }
  function status() {
    const el = document.querySelector(".tp-status");
    if (!el) return;
    el.className = `tp-status ${saveState.startsWith("error") ? "bad" : saveState}`;
    el.textContent = saveState === "pending" || saveState === "saving" ? "Saving…"
      : saveState === "saved" ? "Saved ✓"
      : saveState.startsWith("error") ? `Not saved: ${saveState.slice(6)}`
      : state.saved ? `Saved · updated ${new Date(state.updatedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : "Draft: start typing to save";
  }
  function setPath(path, value) {
    const keys = path.split(".");
    let o = state.plan;
    for (let i = 0; i < keys.length - 1; i++) o = o[/^\d+$/.test(keys[i]) ? Number(keys[i]) : keys[i]];
    const last = keys[keys.length - 1];
    o[/^\d+$/.test(last) ? Number(last) : last] = value;
  }

  /* ---------- plan check ---------- */
  function planCheck() {
    const p = state.plan;
    const setups = new Set(p.setups.map((s) => norm(s.name)).filter(Boolean));
    const sessions = new Set(p.sessions.map((s) => norm(s.name)).filter(Boolean));
    const maxT = Number(state.meta.gj_limits?.maxTrades) || 0;
    const d = new Date();
    const from = checkRange === "month" ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-01` : checkRange === "90" ? (() => { const x = new Date(); x.setDate(x.getDate() - 90); return `${x.getFullYear()}-${pad(x.getMonth() + 1)}-${pad(x.getDate())}`; })() : "0000";
    const list = state.trades.filter((t) => t.trade_date >= from && t.trade_date <= today());
    const perDay = new Map();
    const rows = list.map((t) => {
      const n = (perDay.get(t.trade_date) || 0) + 1; perDay.set(t.trade_date, n);
      const why = [];
      if (setups.size && !setups.has(norm(t.setup))) why.push("setup");
      if (sessions.size && !sessions.has(norm(t.session))) why.push("session");
      if (maxT && n > maxT) why.push("over trades/day");
      if (t.rules_followed === false) why.push("rules broken");
      return { t, why };
    });
    const inside = rows.filter((r) => !r.why.length), outside = rows.filter((r) => r.why.length);
    const sum = (l) => l.reduce((a, r) => a + net(r.t), 0);
    const reasons = {};
    outside.forEach((r) => r.why.forEach((w) => { reasons[w] = reasons[w] || { n: 0, p: 0 }; reasons[w].n += 1; reasons[w].p += net(r.t); }));
    return { total: rows.length, inside: inside.length, outside: outside.length, inP: sum(inside), outP: sum(outside), reasons, hasRules: setups.size || sessions.size || maxT };
  }
  function checkHtml() {
    const c = planCheck();
    const label = { month: "This month", "90": "Last 90 days", all: "All time" }[checkRange];
    const tabs = ["month", "90", "all"].map((k) => `<button type="button" data-range="${k}" aria-pressed="${k === checkRange}">${{ month: "This month", "90": "90 days", all: "All time" }[k]}</button>`).join("");
    const share = c.total ? Math.round((c.inside / c.total) * 100) : 0;
    const why = { setup: "Setup not in your playbook", session: "Outside your sessions", "over trades/day": "Over your trades per day", "rules broken": "Marked rules broken" };
    return `<section class="tp-check">
      <div class="tp-check-head"><div><p>PLAN CHECK</p><h3>Are you trading your plan?</h3></div><div class="tp-tabs" role="group" aria-label="Period">${tabs}</div></div>
      ${!c.total ? `<p class="tp-muted">No trades ${label.toLowerCase() === "this month" ? "this month" : "in this period"} yet.</p>` : `
      <div class="tp-check-grid">
        <div class="tp-ring" style="--p:${share}"><strong>${share}%</strong><small>inside plan</small></div>
        <div class="tp-check-col ok"><span>Inside your plan</span><strong class="${tone(c.inP)}">${esc(money(c.inP))}</strong><small>${c.inside} trade${c.inside === 1 ? "" : "s"}${c.inside ? ` · ${esc(money(c.inP / c.inside))} avg` : ""}</small></div>
        <div class="tp-check-col bad"><span>Outside your plan</span><strong class="${tone(c.outP)}">${esc(money(c.outP))}</strong><small>${c.outside} trade${c.outside === 1 ? "" : "s"}${c.outside ? ` · ${esc(money(c.outP / c.outside))} avg` : ""}</small></div>
      </div>
      ${Object.keys(c.reasons).length ? `<ul class="tp-reasons">${Object.entries(c.reasons).sort((a, b) => a[1].p - b[1].p).map(([k, v]) => `<li><span>${esc(why[k] || k)}</span><b>${v.n}×</b><em class="${tone(v.p)}">${esc(money(v.p))}</em></li>`).join("")}</ul>` : `<p class="tp-good">Every trade ${label.toLowerCase()} fits your plan. ✓</p>`}
      <p class="tp-muted tp-small">A trade counts as inside your plan when its setup is in your playbook, its session is one of yours, it's within your trades-per-day limit, and its rules were followed. Names must match what you pick when logging a trade.</p>`}
    </section>`;
  }

  /* ---------- page ---------- */
  const ta = (path, value, ph, rows = 2) => `<textarea data-k="${path}" rows="${rows}" placeholder="${esc(ph)}">${esc(value)}</textarea>`;
  const inp = (path, value, ph, list = "") => `<input type="text" data-k="${path}" value="${esc(value)}" placeholder="${esc(ph)}" ${list ? `list="${list}"` : ""}>`;
  const sec = (n, kicker, title, body, extra = "") => `<section class="tp-sec" id="tp-${n}"><header><span class="tp-num">${n}</span><div><p>${kicker}</p><h3>${title}</h3></div>${extra}</header>${body}</section>`;

  function planHtml() {
    const p = state.plan;
    const L = state.meta.gj_limits || {};
    const rules = (state.meta.gj_checklist?.rules || window.greensJournalTradeAssist?.rules?.() || []).filter(Boolean);
    const sessOpts = most(state.trades, "session"), setupOpts = most(state.trades, "setup");
    const limitRow = (label, v, unit) => `<div><span>${label}</span><strong>${v ? `${unit === "$" ? `$${Number(v).toLocaleString("en-US")}` : v}` : "Not set"}</strong></div>`;
    return `<datalist id="tp-sess">${sessOpts.map((s) => `<option value="${esc(s)}">`).join("")}</datalist><datalist id="tp-setup">${setupOpts.map((s) => `<option value="${esc(s)}">`).join("")}</datalist>
      <div class="tp-doc" data-plan>
        <div class="tp-print-head"><strong>Greens Journal</strong><span>Trading plan · printed ${esc(new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }))}</span></div>
        ${checkHtml()}
        <nav class="tp-toc" aria-label="Plan sections">${["Why & goals", "Markets & sessions", "Setups", "Risk", "Checklist", "Routine", "Hard rules"].map((t, i) => `<a href="#tp-${i + 1}" data-jump="${i + 1}">${i + 1}. ${t}</a>`).join("")}</nav>
        ${sec(1, "FOUNDATION", "Why I trade and what I'm aiming for", `<div class="tp-two">
          <label>Why I trade${ta("why", p.why, "What trading gives me, and the trader I want to be.", 3)}</label>
          <label>Goals${ta("goals", p.goals, "e.g. Grow the account 5% a month · No red week bigger than $300 · Follow my rules on every trade", 3)}</label></div>`)}
        ${sec(2, "WHERE & WHEN", "Markets and sessions", `<div class="tp-two">
          <label>Markets I trade${inp("markets", p.markets, "e.g. NAS100, ES")}</label>
          <label>Days I trade${inp("days", p.days, "e.g. Monday – Friday, no Fridays after 11 AM")}</label></div>
          <div class="tp-sub">Sessions <small>Name them exactly as you pick them when logging a trade.</small></div>
          <ul class="tp-list">${p.sessions.map((s, i) => `<li>${inp(`sessions.${i}.name`, s.name, "Session, e.g. New York AM", "tp-sess")}${inp(`sessions.${i}.window`, s.window, "Time window, e.g. 9:30 – 11:00 ET")}<button type="button" class="tp-x" data-del="sessions.${i}" aria-label="Remove session">×</button></li>`).join("")}</ul>
          <button type="button" class="tp-add" data-add="sessions">+ Add a session</button>`)}
        ${sec(3, "PLAYBOOK", "My setups", `<p class="tp-muted">Only these setups are inside your plan. Write each one so someone else could trade it.</p>
          <div class="tp-setups">${p.setups.map((s, i) => `<article class="tp-setup">
            <header>${inp(`setups.${i}.name`, s.name, "Setup name", "tp-setup")}<button type="button" class="tp-x" data-del="setups.${i}" aria-label="Remove setup">×</button></header>
            <div class="tp-grid">
              <label>When it's valid${ta(`setups.${i}.context`, s.context, "Bias, time window, market conditions")}</label>
              <label>Entry${ta(`setups.${i}.entry`, s.entry, "Exact trigger, e.g. MSS + FVG retrace")}</label>
              <label>Stop${ta(`setups.${i}.stop`, s.stop, "Where the idea is wrong")}</label>
              <label>Target${ta(`setups.${i}.target`, s.target, "e.g. Opposing liquidity, min 2R")}</label>
              <label>Managing the trade${ta(`setups.${i}.manage`, s.manage, "Partials, break-even, trailing")}</label>
              <label>Don't take it when${ta(`setups.${i}.avoid`, s.avoid, "e.g. Red-folder news, choppy open")}</label>
            </div></article>`).join("")}</div>
          <button type="button" class="tp-add" data-add="setups">+ Add a setup</button>`)}
        ${sec(4, "PROTECTION", "Risk management", `<div class="tp-limits">${limitRow("Max loss per trade", L.perTrade, "$")}${limitRow("Daily loss limit", L.daily, "$")}${limitRow("Max trades per day", L.maxTrades, "")}</div>
          <div class="tp-two"><label>Position sizing${ta("sizing", p.sizing, "e.g. 0.02 lots on NAS100 · size so the stop costs ≤ my max loss", 2)}</label>
          <label>Weekly / drawdown rules${ta("maxContracts", p.maxContracts, "e.g. Down $500 in a week → half size until a green week", 2)}</label></div>`,
          `<button type="button" class="tp-edit" data-limits>Edit limits</button>`)}
        ${sec(5, "BEFORE EVERY TRADE", "Pre-trade checklist", rules.length ? `<ol class="tp-rules">${rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ol><p class="tp-muted tp-small">These are the same rules you tick in the trade form.</p>` : `<p class="tp-muted">No checklist rules yet.</p>`,
          `<button type="button" class="tp-edit" data-rules>Edit rules</button>`)}
        ${sec(6, "DAILY ROUTINE", "Before, during and after the session", `<div class="tp-three">
          <label>Before${ta("routine.pre", p.routine.pre, "Mark HTF levels, check news, write bias in Daily analysis", 4)}</label>
          <label>During${ta("routine.during", p.routine.during, "Only trade my windows, wait for my setup, no chart-hopping", 4)}</label>
          <label>After${ta("routine.post", p.routine.post, "Log every trade with a screenshot, note one lesson", 4)}</label></div>`)}
        ${sec(7, "NON-NEGOTIABLE", "Hard rules", `<ul class="tp-list tp-hard">${p.hardRules.map((r, i) => `<li><span class="tp-bullet">⛔</span>${inp(`hardRules.${i}`, r, "A rule you never break")}<button type="button" class="tp-x" data-del="hardRules.${i}" aria-label="Remove rule">×</button></li>`).join("")}</ul>
          <button type="button" class="tp-add" data-add="hardRules">+ Add a rule</button>`)}
      </div>`;
  }
  function setupHtml() {
    return `<div class="tp-setupbox"><h3>One-time setup</h3><p>Your trading plan needs a place in your database. Copy this, open the Supabase SQL editor, paste it and press Run. It only adds a new empty table.</p>
      <pre>${esc(SETUP_SQL)}</pre><div class="tp-setup-actions"><button type="button" class="mr-primary" data-copy>Copy SQL</button><button type="button" class="tp-edit" data-recheck>I've run it, check again</button></div></div>`;
  }

  function render() {
    const wsEl = document.querySelector(".workspace");
    if (!wsEl || currentView !== VIEW) return;
    wsEl.classList.add("plan-active");
    let page = wsEl.querySelector(".plan-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "plan-page";
      page.addEventListener("click", onClick);
      page.addEventListener("input", onInput);
      page.addEventListener("focusout", (e) => { if (e.target.matches("[data-k]") && saveTimer) save(); });
      wsEl.appendChild(page);
    }
    const y = window.scrollY;
    let body;
    if (state.status === "loading" || state.status === "idle") body = `<div class="wr-loading"><i></i>Loading your plan…</div>`;
    else if (state.status === "signed-out") body = `<div class="wr-loading">Sign in to see your trading plan.</div>`;
    else if (state.status === "error") body = `<div class="wr-loading bad">Couldn't load your plan: ${esc(state.error)} <button type="button" class="tp-edit" data-recheck>Try again</button></div>`;
    else if (state.status === "setup") body = setupHtml();
    else body = planHtml();
    page.innerHTML = `<header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Trading plan</h1></div>
      <div class="mr-actions">${state.status === "ready" ? `<span class="tp-status"></span><button type="button" class="mr-print" data-print>⎙ Print / Save PDF</button>` : ""}</div></header>
      <div class="goals-content tp-content">${body}</div>`;
    page.querySelectorAll("textarea").forEach(grow);
    status();
    window.scrollTo(0, y);
  }
  function grow(el) { el.style.height = "auto"; el.style.height = `${el.scrollHeight + 2}px`; }

  function onInput(e) {
    const el = e.target;
    if (!el.matches("[data-k]") || !state.plan) return;
    setPath(el.dataset.k, el.value);
    if (el.tagName === "TEXTAREA") grow(el);
    if (/^(setups\.\d+\.name|sessions\.\d+\.name)$/.test(el.dataset.k)) refreshCheck();
    queueSave();
  }
  function refreshCheck() {
    const box = document.querySelector(".plan-page .tp-check");
    if (box) box.outerHTML = checkHtml();
  }
  function onClick(e) {
    const t = e.target.closest("button, a[data-jump]");
    if (!t) return;
    const p = state.plan;
    if (t.matches("[data-jump]")) { e.preventDefault(); document.getElementById(`tp-${t.dataset.jump}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    if (t.matches("[data-add]")) {
      const k = t.dataset.add;
      if (k === "sessions") p.sessions.push({ name: "", window: "" });
      if (k === "setups") p.setups.push({ name: "", context: "", entry: "", stop: "", target: "", manage: "", avoid: "" });
      if (k === "hardRules") p.hardRules.push("");
      render();
      const all = document.querySelectorAll(`.plan-page [data-k^="${k}."]`);
      const last = k === "setups" ? document.querySelector(`.plan-page [data-k="setups.${p.setups.length - 1}.name"]`) : all[k === "sessions" ? all.length - 2 : all.length - 1];
      last?.focus();
      return;
    }
    if (t.matches("[data-del]")) {
      const [k, i] = t.dataset.del.split(".");
      const item = p[k][Number(i)];
      const filled = typeof item === "string" ? item.trim() : Object.values(item).some((v) => String(v).trim());
      if (filled && !confirm(k === "setups" ? `Remove the setup “${item.name || "untitled"}” from your plan?` : "Remove this from your plan?")) return;
      p[k].splice(Number(i), 1);
      render(); refreshCheck(); queueSave();
      return;
    }
    if (t.matches("[data-range]")) { checkRange = t.dataset.range; refreshCheck(); return; }
    if (t.matches("[data-limits]")) { window.greensJournalOpenLimits ? window.greensJournalOpenLimits() : alert("Open the Calendar to set your loss limits."); return; }
    if (t.matches("[data-rules]")) { window.greensJournalTradeAssist?.openSettings ? window.greensJournalTradeAssist.openSettings() : alert("Open Log a trade → Pre-trade checklist → ⚙ to edit your rules."); return; }
    if (t.matches("[data-print]")) { printPlan(); return; }
    if (t.matches("[data-copy]")) { navigator.clipboard?.writeText(SETUP_SQL).then(() => { t.textContent = "Copied ✓"; }); return; }
    if (t.matches("[data-recheck]")) { state.status = "idle"; load(); }
  }
  function printPlan() {
    if (saveTimer) save();
    const old = document.title;
    document.title = "Greens Journal - Trading plan";
    document.documentElement.classList.add("tp-printing");
    const done = () => { document.title = old; document.documentElement.classList.remove("tp-printing"); window.removeEventListener("afterprint", done); };
    window.addEventListener("afterprint", done);
    setTimeout(() => { window.print(); setTimeout(done, 500); }, 50);
  }

  /* ---------- navigation ---------- */
  function deactivate() {
    if (currentView !== VIEW) return;
    if (saveTimer) save();
    currentView = "";
    const ws = document.querySelector(".workspace");
    ws?.classList.remove("plan-active");
    ws?.querySelector(".plan-page")?.remove();
    document.querySelectorAll(".plan-nav-button").forEach((b) => b.classList.remove("active"));
  }
  function show() {
    currentView = VIEW;
    document.querySelectorAll(".sidebar nav button").forEach((b) => b.classList.toggle("active", b.classList.contains("plan-nav-button")));
    render();
    load();
    window.scrollTo(0, 0);
  }
  window.greensJournalOpenTradingPlan = show;
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.75h10.5L19 8.25v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5.75a1 1 0 0 1 1-1Z"/><path d="M8 10h8M8 13.5h8M8 17h5"/><path d="m14.5 4.75v3.5H19"/></svg>';
  function installNavigation() {
    const nav = document.querySelector('.sidebar nav[aria-label="Dashboard navigation"]');
    if (!nav) return;
    nav.querySelectorAll("button:not(.plan-nav-button)").forEach((b) => {
      if (b.dataset.planExitBound) return;
      b.dataset.planExitBound = "true";
      b.addEventListener("click", deactivate, { capture: true });
    });
    if (!nav.querySelector(".plan-nav-button")) {
      const b = document.createElement("button");
      b.className = "plan-nav-button";
      b.type = "button";
      b.title = "Trading plan";
      b.innerHTML = `<span data-premium-icon="true">${icon}</span> Trading plan`;
      b.addEventListener("click", show);
      const after = nav.querySelector(".goals-nav-button");
      nav.insertBefore(b, after ? after.nextSibling : nav.querySelector(".daily-analysis-nav-button") || nav.querySelector(".mobile-signout") || null);
    }
    if (currentView === VIEW) nav.querySelector(".plan-nav-button")?.classList.add("active");
  }
  window.addEventListener("beforeunload", () => { if (saveTimer) save(); });
  // year-in-review notes live in the same row: keep them when the plan saves
  window.addEventListener("gj:plan-years", (e) => { if (state.plan) state.plan.years = e.detail; });
  window.addEventListener("gj:trades-changed", () => { if (currentView === VIEW) { state.status = "ready"; load(); } });

  let queued = false, hadModal = false;
  function sync() {
    installNavigation();
    if (currentView === VIEW && !document.querySelector(".plan-page")) render();
    // the limits / checklist editors are dialogs; when one closes, show the new values
    const modal = !!document.querySelector(".gj-guard-modal");
    if (hadModal && !modal && currentView === VIEW) refreshMeta();
    hadModal = modal;
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".plan-page"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  sync();
})();
