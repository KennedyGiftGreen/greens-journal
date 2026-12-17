/* Greens Journal — Weekly review
   A "Weekly review" page in the sidebar. Each trading week (Mon–Sun) gets a card with
   that week's numbers and three questions: what worked, what to stop, and one focus
   for next week, plus a 1–5 discipline score. Reviews save to your account
   (weekly_reviews table), so they're on every device and in your backups.
   A reminder appears from Friday evening to Monday if last week isn't reviewed yet. */
(() => {
  const VIEW = "weekly-review";
  const TABLE = "weekly_reviews";
  const PROJECT_REF = "lgywsxglwkdsbzwrzpfe";
  const REMIND_KEY = "greens-journal-review-reminded";
  const SETUP_SQL = `-- Greens Journal: weekly reviews (run once)
create table if not exists public.weekly_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  week_start date not null,
  worked text,
  stop_doing text,
  focus text,
  rating smallint check (rating between 1 and 5),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, week_start)
);
alter table public.weekly_reviews enable row level security;
drop policy if exists "Own weekly reviews: read" on public.weekly_reviews;
drop policy if exists "Own weekly reviews: add" on public.weekly_reviews;
drop policy if exists "Own weekly reviews: edit" on public.weekly_reviews;
drop policy if exists "Own weekly reviews: delete" on public.weekly_reviews;
create policy "Own weekly reviews: read" on public.weekly_reviews for select using (auth.uid() = user_id);
create policy "Own weekly reviews: add" on public.weekly_reviews for insert with check (auth.uid() = user_id);
create policy "Own weekly reviews: edit" on public.weekly_reviews for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Own weekly reviews: delete" on public.weekly_reviews for delete using (auth.uid() = user_id);
grant select, insert, update, delete on public.weekly_reviews to authenticated;`;

  const client = () => window.greensJournalSupabase;
  let currentView = "";
  let state = { status: "idle", trades: [], reviews: new Map(), error: "", userId: "" };
  let openWeek = null;
  let showAll = false;
  let reminded = false;
  let remindScheduled = false;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = true) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
    return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s;
  };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const pad = (n) => String(n).padStart(2, "0");
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dateOf = (iso) => new Date(`${iso}T12:00:00`);
  function weekStart(iso) {
    const d = dateOf(iso);
    const dow = (d.getDay() + 6) % 7; // Monday = 0
    d.setDate(d.getDate() - dow);
    return isoOf(d);
  }
  function weekLabel(ws) {
    const a = dateOf(ws), b = dateOf(ws); b.setDate(b.getDate() + 6);
    const sameMonth = a.getMonth() === b.getMonth();
    const left = a.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const right = b.toLocaleDateString("en-US", sameMonth ? { day: "numeric" } : { month: "short", day: "numeric" });
    return `${left} – ${right}, ${b.getFullYear()}`;
  }
  const thisWeek = () => weekStart(isoOf(new Date()));
  const lastWeek = () => { const d = dateOf(thisWeek()); d.setDate(d.getDate() - 7); return isoOf(d); };
  const missingTable = (e) => e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(e.message || ""));

  async function load() {
    if (!client()) return;
    state.status = "loading";
    render();
    try {
      const { data: sess } = await client().auth.getSession();
      state.userId = sess?.session?.user?.id || "";
      if (!state.userId) { state.status = "signed-out"; render(); return; }
      const [tr, rv] = await Promise.all([
        client().from("trades").select("trade_date,pnl,fees,setup,grade,rules_followed,mistakes,symbol").order("trade_date").limit(10000),
        client().from(TABLE).select("*").order("week_start", { ascending: false }).limit(1000),
      ]);
      if (tr.error) throw tr.error;
      state.trades = tr.data || [];
      if (rv.error) {
        if (missingTable(rv.error)) { state.status = "setup"; render(); return; }
        throw rv.error;
      }
      state.reviews = new Map((rv.data || []).map((r) => [r.week_start, r]));
      state.status = "ready";
    } catch (e) {
      state.status = "error";
      state.error = e.message || String(e);
    }
    render();
  }

  /* ---------- Week stats ---------- */
  function weeks() {
    const map = new Map();
    for (const t of state.trades) {
      const ws = weekStart(t.trade_date);
      if (!map.has(ws)) map.set(ws, []);
      map.get(ws).push(t);
    }
    for (const ws of [thisWeek(), lastWeek(), ...state.reviews.keys()]) if (!map.has(ws)) map.set(ws, []);
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([ws, list]) => ({ ws, list, stats: statsOf(list) }));
  }
  function limitsNow() { try { return JSON.parse(localStorage.getItem("greens-journal-limits") || "null"); } catch { return null; } }
  function statsOf(list) {
    const nets = list.map(net);
    const total = nets.reduce((s, n) => s + n, 0);
    const wins = nets.filter((n) => n > 0).length, losses = nets.filter((n) => n < 0).length;
    const days = new Map();
    list.forEach((t) => { const d = days.get(t.trade_date) || { pnl: 0, n: 0, worst: 0 }; const v = net(t); d.pnl += v; d.n++; d.worst = Math.min(d.worst, v); days.set(t.trade_date, d); });
    const best = list.reduce((a, t) => (!a || net(t) > net(a) ? t : a), null);
    const worst = list.reduce((a, t) => (!a || net(t) < net(a) ? t : a), null);
    const mistakes = new Map();
    list.forEach((t) => {
      const arr = Array.isArray(t.mistakes) ? t.mistakes : typeof t.mistakes === "string" && t.mistakes ? t.mistakes.split(/[,;]/) : [];
      arr.map((m) => String(m).trim()).filter(Boolean).forEach((m) => mistakes.set(m, (mistakes.get(m) || 0) + 1));
    });
    const topMistake = [...mistakes.entries()].sort((a, b) => b[1] - a[1])[0] || null;
    const broken = list.filter((t) => t.rules_followed === false).length;
    const lim = limitsNow();
    const limitDays = lim ? [...days.values()].filter((d) => (lim.daily > 0 && d.pnl <= -lim.daily) || (lim.perTrade > 0 && d.worst <= -lim.perTrade) || (lim.maxTrades > 0 && d.n > lim.maxTrades)).length : null;
    return { total, count: list.length, wins, losses, winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0, days: days.size, green: [...days.values()].filter((d) => d.pnl > 0).length, best, worst, topMistake, broken, limitDays };
  }

  /* ---------- Saving ---------- */
  async function save(ws, card) {
    const btn = card.querySelector("[data-save]");
    const status = card.querySelector(".wr-status");
    const val = (n) => card.querySelector(`[name="${n}"]`)?.value.trim() || null;
    const rating = Number(card.querySelector("[data-rating]")?.dataset.rating) || null;
    btn.disabled = true;
    status.textContent = "Saving…";
    const row = { user_id: state.userId, week_start: ws, worked: val("worked"), stop_doing: val("stop_doing"), focus: val("focus"), rating, updated_at: new Date().toISOString() };
    const { data, error } = await client().from(TABLE).upsert(row, { onConflict: "user_id,week_start" }).select().single();
    btn.disabled = false;
    if (error) { status.textContent = `Couldn't save: ${error.message}`; status.classList.add("bad"); return; }
    state.reviews.set(ws, data || row);
    status.textContent = "Saved ✓";
    status.classList.remove("bad");
    setTimeout(() => { openWeek = null; render(); }, 500);
  }

  /* ---------- Rendering ---------- */
  function statCell(label, value, sub = "", cls = "") {
    return `<div><span>${label}</span><strong class="${cls}">${value}</strong>${sub ? `<small>${sub}</small>` : ""}</div>`;
  }
  function weekCard(w, expanded) {
    const r = state.reviews.get(w.ws);
    const s = w.stats;
    const isCurrent = w.ws === thisWeek();
    const chip = r ? `<span class="wr-chip done">✓ Reviewed</span>` : s.count ? `<span class="wr-chip todo">${isCurrent ? "In progress" : "Needs review"}</span>` : `<span class="wr-chip quiet">No trades</span>`;
    const tone = s.total > 0.004 ? "up" : s.total < -0.004 ? "down" : "";
    const stats = `<div class="wr-stats">
      ${statCell("Net P&amp;L", esc(money(s.total)), `${s.count} trade${s.count === 1 ? "" : "s"}`, tone)}
      ${statCell("Win rate", s.count ? `${s.winRate.toFixed(0)}%` : "—", `${s.wins}W · ${s.losses}L`)}
      ${statCell("Green days", s.days ? `${s.green}/${s.days}` : "—", "days traded")}
      ${statCell("Best trade", s.best ? esc(money(net(s.best))) : "—", s.best ? esc(`${s.best.symbol || ""} ${s.best.setup || ""}`.trim()) : "", s.best && net(s.best) > 0 ? "up" : "")}
      ${statCell("Worst trade", s.worst ? esc(money(net(s.worst))) : "—", s.worst ? esc(`${s.worst.symbol || ""} ${s.worst.setup || ""}`.trim()) : "", s.worst && net(s.worst) < 0 ? "down" : "")}
      ${statCell("Discipline flags", `${s.broken + (s.limitDays || 0)}`, [s.broken ? `${s.broken} rule break${s.broken === 1 ? "" : "s"}` : "", s.limitDays ? `${s.limitDays} limit day${s.limitDays === 1 ? "" : "s"}` : "", s.topMistake ? `Top: ${s.topMistake[0]}` : ""].filter(Boolean).map(esc).join(" · ") || "Clean week", s.broken + (s.limitDays || 0) ? "down" : "")}
    </div>`;
    const rating = r?.rating || 0;
    const answers = r ? `<div class="wr-answers">
        ${r.worked ? `<div><span>What worked</span><p>${esc(r.worked)}</p></div>` : ""}
        ${r.stop_doing ? `<div><span>Stop doing</span><p>${esc(r.stop_doing)}</p></div>` : ""}
        ${r.focus ? `<div class="focus"><span>Focus for next week</span><p>${esc(r.focus)}</p></div>` : ""}
      </div>` : "";
    const form = `<div class="wr-form">
        <label><span>✅ What worked this week?</span><textarea name="worked" rows="3" placeholder="Setups, timing, habits you want to keep…">${esc(r?.worked || "")}</textarea></label>
        <label><span>🛑 What should I stop doing?</span><textarea name="stop_doing" rows="3" placeholder="Mistakes, forced trades, rule breaks…">${esc(r?.stop_doing || "")}</textarea></label>
        <label><span>🎯 One focus for next week</span><textarea name="focus" rows="2" placeholder="One clear, checkable goal">${esc(r?.focus || "")}</textarea></label>
        <div class="wr-rating-row"><span>Discipline this week</span><div class="wr-rating" data-rating="${rating}" role="radiogroup" aria-label="Discipline rating">${[1, 2, 3, 4, 5].map((n) => `<button type="button" role="radio" aria-checked="${n === rating}" data-rate="${n}" title="${["", "Poor", "Weak", "OK", "Good", "Excellent"][n]}">${n}</button>`).join("")}</div></div>
        <div class="wr-actions"><span class="wr-status" aria-live="polite"></span><button type="button" class="wr-cancel" data-cancel>Cancel</button><button type="button" class="wr-save" data-save>${r ? "Update review" : "Save review"}</button></div>
      </div>`;
    return `<article class="goal-card wr-card ${expanded ? "open" : ""} ${isCurrent ? "current" : ""}" data-week="${w.ws}">
      <header class="wr-head" data-toggle>
        <div><p>${isCurrent ? "THIS WEEK" : w.ws === lastWeek() ? "LAST WEEK" : "WEEK OF"}</p><h3>${esc(weekLabel(w.ws))}</h3></div>
        <div class="wr-head-right">${rating ? `<span class="wr-score" title="Discipline">${"●".repeat(rating)}<i>${"●".repeat(5 - rating)}</i></span>` : ""}${chip}<span class="wr-caret" aria-hidden="true">⌄</span></div>
      </header>
      ${stats}
      ${expanded ? form : answers || (s.count ? `<button type="button" class="wr-start" data-toggle>${isCurrent ? "Start this week's review" : "Write this week's review"} →</button>` : "")}
    </article>`;
  }

  function setupHtml() {
    return `<article class="goal-card wr-setup">
      <span class="goal-type">One-time setup</span>
      <h3>Turn on weekly reviews</h3>
      <p class="backup-note">Weekly reviews need their own private table in your Greens Journal database so they're saved to your account and show up on every device. This takes about a minute:</p>
      <ol class="wr-steps">
        <li>Open your <a href="https://supabase.com/dashboard/project/${PROJECT_REF}/sql/new" target="_blank" rel="noopener">Supabase SQL editor ↗</a> (sign in with the account that owns Greens Journal).</li>
        <li>Click <strong>Copy setup code</strong> below, paste it into the editor, and press <strong>Run</strong>.</li>
        <li>Come back and click <strong>Check again</strong>.</li>
      </ol>
      <p class="backup-note">It only creates the new table and its privacy rules. It doesn't touch your trades or anything else.</p>
      <div class="wr-setup-actions"><button type="button" class="backup-primary" data-copy-sql>Copy setup code</button><button type="button" class="goal-edit" data-recheck>Check again</button><span class="wr-copied" aria-live="polite"></span></div>
      <details class="wr-sql"><summary>Show the setup code</summary><pre>${esc(SETUP_SQL)}</pre></details>
    </article>`;
  }

  function render() {
    const ws = document.querySelector(".workspace");
    if (!ws || currentView !== VIEW) return;
    ws.classList.add("review-active");
    let page = ws.querySelector(".review-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "review-page";
      page.addEventListener("click", onClick);
      ws.appendChild(page);
    }
    let body = "";
    if (state.status === "loading" || state.status === "idle") body = `<div class="wr-loading">Loading your weeks…</div>`;
    else if (state.status === "signed-out") body = `<div class="wr-loading">Sign in to see your weekly reviews.</div>`;
    else if (state.status === "error") body = `<div class="wr-loading bad">Couldn't load reviews: ${esc(state.error)} <button type="button" class="goal-edit" data-recheck>Try again</button></div>`;
    else if (state.status === "setup") body = setupHtml();
    else {
      const all = weeks();
      const reviewed = all.filter((w) => state.reviews.has(w.ws)).length;
      const withTrades = all.filter((w) => w.list.length && w.ws !== thisWeek());
      const due = withTrades.filter((w) => !state.reviews.has(w.ws)).length;
      if (openWeek === null) {
        const lw = all.find((w) => w.ws === lastWeek());
        openWeek = lw && lw.list.length && !state.reviews.has(lw.ws) ? lw.ws : "";
      }
      let streak = 0;
      for (const w of all.filter((x) => x.ws !== thisWeek() && x.list.length)) { if (state.reviews.has(w.ws)) streak++; else break; }
      const lastFocus = [...state.reviews.values()].sort((a, b) => b.week_start.localeCompare(a.week_start)).find((r) => r.focus);
      const list = showAll ? all : all.slice(0, 8);
      body = `
        <section class="goals-summary" aria-label="Review summary">
          <article><span>Weeks reviewed</span><strong>${reviewed}</strong><small>${withTrades.length} trading weeks so far</small></article>
          <article><span>Waiting for review</span><strong>${due}</strong><small>${due ? "Past weeks with trades" : "You're all caught up"}</small></article>
          <article><span>Review streak</span><strong>${streak}</strong><small>Weeks in a row</small></article>
        </section>
        ${lastFocus ? `<div class="wr-focus-banner"><span>🎯 Current focus</span><p>${esc(lastFocus.focus)}</p><small>From your review of ${esc(weekLabel(lastFocus.week_start))}</small></div>` : ""}
        <section class="goals-list-header"><div><p>YOUR WEEKS</p><h2>Review each trading week</h2></div><button class="goal-refresh" data-recheck type="button">↻ Refresh</button></section>
        <div class="wr-list">${list.map((w) => weekCard(w, w.ws === openWeek)).join("")}</div>
        ${all.length > 8 ? `<button type="button" class="goal-edit wr-more" data-more>${showAll ? "Show fewer weeks" : `Show all ${all.length} weeks`}</button>` : ""}`;
    }
    page.innerHTML = `
      <header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Weekly review</h1></div></header>
      <div class="goals-content">
        <section class="goals-intro"><div><p>BETTER EVERY WEEK</p><h2>Look back. Adjust. Repeat.</h2><span>Three honest answers each weekend: what worked, what to stop, and one focus for next week. Your answers are saved alongside that week's numbers.</span></div></section>
        ${body}
      </div>`;
    const card = page.querySelector(".wr-card.open");
    card?.querySelector("textarea")?.focus({ preventScroll: true });
  }

  function onClick(e) {
    const t = e.target;
    if (t.closest("[data-recheck]")) { load(); return; }
    if (t.closest("[data-more]")) { showAll = !showAll; render(); return; }
    if (t.closest("[data-copy-sql]")) {
      const note = document.querySelector(".wr-copied");
      navigator.clipboard?.writeText(SETUP_SQL).then(() => { note.textContent = "Copied ✓ — paste it in the SQL editor and press Run"; }, () => { document.querySelector(".wr-sql").open = true; note.textContent = "Select the code below and copy it."; });
      return;
    }
    const card = t.closest(".wr-card");
    if (!card) return;
    const ws = card.dataset.week;
    const rate = t.closest("[data-rate]");
    if (rate) {
      const group = card.querySelector("[data-rating]");
      group.dataset.rating = rate.dataset.rate;
      group.querySelectorAll("[data-rate]").forEach((b) => b.setAttribute("aria-checked", String(b === rate)));
      return;
    }
    if (t.closest("[data-save]")) { save(ws, card); return; }
    if (t.closest("[data-cancel]")) { openWeek = ""; render(); return; }
    if (t.closest("[data-toggle]") && !card.classList.contains("open")) { openWeek = ws; render(); card.scrollIntoView?.({ block: "nearest" }); }
    else if (t.closest(".wr-head")) { openWeek = ""; render(); }
  }

  /* ---------- Navigation ---------- */
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4.5" width="16" height="15.5" rx="3"/><path d="M8 3v3M16 3v3M4 9.5h16M8.5 14.5l2.2 2.2 4.8-4.8"/></svg>';
  function deactivate() {
    currentView = "";
    const ws = document.querySelector(".workspace");
    ws?.classList.remove("review-active");
    ws?.querySelector(".review-page")?.remove();
    document.querySelectorAll(".review-nav-button").forEach((b) => b.classList.remove("active"));
  }
  function show() {
    currentView = VIEW;
    document.querySelectorAll(".sidebar nav button").forEach((b) => b.classList.toggle("active", b.classList.contains("review-nav-button")));
    render();
    load();
  }
  window.greensJournalOpenWeeklyReview = show;
  function installNavigation() {
    const nav = document.querySelector('.sidebar nav[aria-label="Dashboard navigation"]');
    if (!nav) return;
    nav.querySelectorAll("button:not(.review-nav-button)").forEach((b) => {
      if (b.dataset.reviewExitBound) return;
      b.dataset.reviewExitBound = "true";
      b.addEventListener("click", deactivate, { capture: true });
    });
    if (!nav.querySelector(".review-nav-button")) {
      const b = document.createElement("button");
      b.className = "review-nav-button";
      b.type = "button";
      b.title = "Weekly review";
      b.innerHTML = `<span data-premium-icon="true">${icon}</span> Weekly review`;
      b.addEventListener("click", show);
      const after = nav.querySelector(".daily-analysis-nav-button");
      nav.insertBefore(b, after ? after.nextSibling : nav.querySelector(".mobile-signout") || null);
    }
    if (currentView === VIEW) nav.querySelector(".review-nav-button")?.classList.add("active");
  }

  /* ---------- Weekend reminder ---------- */
  async function maybeRemind() {
    if (reminded || !client() || !document.querySelector(".sidebar")) return;
    reminded = true;
    const now = new Date();
    const dow = now.getDay(); // 0 Sun … 6 Sat
    const weekend = dow === 6 || dow === 0 || (dow === 5 && now.getHours() >= 16) || dow === 1;
    if (!weekend) return;
    try { if (sessionStorage.getItem(REMIND_KEY)) return; } catch { /* ignore */ }
    const target = dow === 1 ? lastWeek() : thisWeek();
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) return;
      const end = dateOf(target); end.setDate(end.getDate() + 6);
      const [tr, rv] = await Promise.all([
        client().from("trades").select("id", { count: "exact", head: true }).gte("trade_date", target).lte("trade_date", isoOf(end)),
        client().from(TABLE).select("id").eq("week_start", target).limit(1),
      ]);
      if (rv.error || !tr.count || (rv.data && rv.data.length)) return;
      sessionStorage.setItem(REMIND_KEY, "1");
    } catch { return; }
    const el = document.createElement("div");
    el.className = "goals-toast backup-toast backup-reminder wr-reminder";
    el.innerHTML = `<span>🗓</span><div><strong>Time for your weekly review</strong><small>${esc(weekLabel(target))} · takes 3 minutes</small></div><button type="button" class="backup-reminder-go">Review</button><button type="button" class="backup-reminder-close" aria-label="Dismiss">×</button>`;
    document.body.appendChild(el);
    el.querySelector(".backup-reminder-go").addEventListener("click", () => { el.remove(); openWeek = target; show(); });
    el.querySelector(".backup-reminder-close").addEventListener("click", () => el.remove());
    setTimeout(() => el.remove(), 20000);
  }

  let queued = false;
  function sync() {
    installNavigation();
    if (currentView === VIEW && !document.querySelector(".review-page")) render();
    if (!remindScheduled && document.querySelector(".sidebar")) { remindScheduled = true; setTimeout(maybeRemind, 6000); }
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".review-page"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  sync();
})();
