/* Greens Journal — Weekly review (v2)
   A "Weekly review" page in the sidebar. Each trading week (Mon–Sun) gets a card with:
   - a day-by-day P&L strip and the week's key numbers
   - discipline flags (rule breaks, limit days, mistake tags) you can edit right there:
     tap a trade to switch "Rules followed" or toggle its mistake tags (saved to that trade)
   - three questions with one-tap suggestions from your numbers, and a 1–5 discipline score
   - autosave while you type, so there's no save button to forget
   Reviews live in your account (weekly_reviews table): every device, and in your backups. */
(() => {
  const VIEW = "weekly-review";
  const TABLE = "weekly_reviews";
  const PROJECT_REF = "lgywsxglwkdsbzwrzpfe";
  const REMIND_KEY = "greens-journal-review-reminded";
  const TAGS = ["FOMO", "Early entry", "Late entry", "Early exit", "Held too long", "Oversized", "Moved stop", "No stop", "Revenge trade", "Overtrading", "Ignored bias", "Broke setup rules"];
  const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const SETUP_SQL = `-- Greens Journal: weekly reviews (run once)
create table if not exists public.weekly_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  week_start date not null,
  worked text, stop_doing text, focus text,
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
  let state = { status: "idle", trades: [], reviews: new Map(), error: "", userId: "", charts: [] };
  const signed = new Map(); // "bucket|path" -> { url, exp }
  let focusChecks = {}; // { week_start: "yes" | "partly" | "no" }, saved in your account
  let uploader = null; // { ws, day, target: "analysis" | tradeId, files: [], busy, error }
  let tradeChartsAdded = false;
  let confirmDel = ""; // chart key waiting for delete confirmation
  const deleting = new Set();
  const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
  const MAX_SIZE = 8 * 1024 * 1024;
  let openWeek = null;
  let pendingScroll = ""; // week to scroll to once the list has loaded
  let showAll = false;
  let filter = "all"; // all | todo | done
  const tagsOpen = new Set();
  const isDone = (ws) => { const r = state.reviews.get(ws); return !!(r && (r.worked || r.stop_doing || r.focus)); };
  let remindScheduled = false;
  const timers = new Map();

  /* ---------- helpers ---------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = true) => {
    const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
    return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s;
  };
  const shortMoney = (v) => { const a = Math.abs(v); const s = a >= 1000 ? `$${(a / 1000).toFixed(1)}k` : `$${Math.round(a)}`; return v < -0.004 ? `−${s}` : v > 0.004 ? `+${s}` : "$0"; };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const tagsOf = (t) => (Array.isArray(t.mistakes) ? t.mistakes : typeof t.mistakes === "string" && t.mistakes ? t.mistakes.split(/[,;]/) : []).map((m) => String(m).trim()).filter(Boolean);
  const pad = (n) => String(n).padStart(2, "0");
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const dateOf = (iso) => new Date(`${iso}T12:00:00`);
  const addDays = (iso, n) => { const d = dateOf(iso); d.setDate(d.getDate() + n); return isoOf(d); };
  const weekStart = (iso) => { const d = dateOf(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoOf(d); };
  const thisWeek = () => weekStart(isoOf(new Date()));
  const lastWeek = () => addDays(thisWeek(), -7);
  const shortDate = (iso) => dateOf(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  function weekLabel(ws) {
    const a = dateOf(ws), b = dateOf(addDays(ws, 6));
    const left = a.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    const right = b.toLocaleDateString("en-US", a.getMonth() === b.getMonth() ? { day: "numeric" } : { month: "short", day: "numeric" });
    return `${left} – ${right}, ${b.getFullYear()}`;
  }
  const limitsNow = () => { try { return JSON.parse(localStorage.getItem("greens-journal-limits") || "null"); } catch { return null; } };
  const missingTable = (e) => e && (e.code === "42P01" || e.code === "PGRST205" || /does not exist|schema cache|Could not find the table/i.test(e.message || ""));

  /* ---------- data ---------- */
  async function load() {
    if (!client()) return;
    if (state.status !== "ready") { state.status = "loading"; render(); }
    try {
      const { data: sess } = await client().auth.getSession();
      state.userId = sess?.session?.user?.id || "";
      focusChecks = { ...(sess?.session?.user?.user_metadata?.gj_focus || {}) };
      const meta = sess?.session?.user?.user_metadata?.gj_limits;
      if (meta) { try { localStorage.setItem("greens-journal-limits", JSON.stringify(meta)); } catch { /* ignore */ } }
      if (!state.userId) { state.status = "signed-out"; render(); return; }
      const [tr, rv] = await Promise.all([
        client().from("trades").select("id,trade_date,pnl,fees,setup,session,symbol,grade,rules_followed,mistakes").order("trade_date").order("id").limit(10000),
        client().from(TABLE).select("*").order("week_start", { ascending: false }).limit(1000),
      ]);
      if (tr.error) throw tr.error;
      state.trades = tr.data || [];
      await loadCharts();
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

  /* ---------- last week's focus: did I stick to it? ---------- */
  function previousFocus(ws) {
    const prev = [...state.reviews.values()].filter((r) => r.focus && r.week_start < ws).sort((a, b) => b.week_start.localeCompare(a.week_start))[0];
    return prev ? { text: prev.focus.replace(/^•\s*/gm, "").trim(), from: prev.week_start } : null;
  }
  function autoCheck(focus, w) {
    const text = focus.toLowerCase();
    const days = w.s.days.filter((d) => d.n);
    if (!days.length) return null;
    const max = text.match(/max(?:imum)?\.?\s*(\d+)\s*trades?/);
    if (max) {
      const n = Number(max[1]);
      const most = days.reduce((a, d) => (d.n > a.n ? d : a), days[0]);
      return most.n <= n
        ? { ok: true, note: `Most in one day was ${most.n} trade${most.n === 1 ? "" : "s"}` }
        : { ok: false, note: `${most.n} trades on ${dateOf(most.iso).toLocaleDateString("en-US", { weekday: "long" })}` };
    }
    const tag = TAGS.concat(w.s.tags.map((t) => t[0])).find((t) => text.includes(t.toLowerCase()) && /\b(zero|no|stop|avoid|without)\b/.test(text));
    if (tag) {
      const hit = w.s.tags.find((t) => t[0] === tag);
      return hit ? { ok: false, note: `${tag} tagged ${hit[1]}×` } : { ok: true, note: `No ${tag} trades tagged` };
    }
    const lim = text.match(/(?:stop|limit|max loss).*?\$\s*(\d+(?:\.\d+)?)/);
    if (lim) {
      const cap = Number(lim[1]);
      const worstDay = days.reduce((a, d) => (d.pnl < a.pnl ? d : a), days[0]);
      return worstDay.pnl >= -cap - 0.004 ? { ok: true, note: `Worst day ${money(worstDay.pnl)}` } : { ok: false, note: `${dateOf(worstDay.iso).toLocaleDateString("en-US", { weekday: "long" })} hit ${money(worstDay.pnl)}` };
    }
    if (/rule/.test(text)) return w.s.broken ? { ok: false, note: `${w.s.broken} rule break${w.s.broken === 1 ? "" : "s"}` } : { ok: true, note: "Rules followed on every trade" };
    return null;
  }
  async function saveFocusCheck(ws, value, card) {
    const prev = focusChecks[ws];
    if (value) focusChecks[ws] = value; else delete focusChecks[ws];
    rerenderCard(card);
    const { error } = await client().auth.updateUser({ data: { gj_focus: focusChecks } });
    if (error) {
      if (prev) focusChecks[ws] = prev; else delete focusChecks[ws];
      rerenderCard(card);
      const note = card.querySelector(".wr-fc-note");
      if (note) { note.textContent = `Couldn't save: ${error.message}`; note.classList.add("bad"); }
    }
  }
  function focusCheckHtml(w) {
    const f = previousFocus(w.ws);
    if (!f || !w.s.count) return "";
    const v = focusChecks[w.ws] || "";
    const auto = autoCheck(f.text, w);
    const opt = (k, label) => `<button type="button" data-fc="${k}" aria-pressed="${v === k}" class="fc-${k}">${label}</button>`;
    return `<div class="wr-fc ${v ? `set-${v}` : ""}">
      <div class="wr-fc-text"><span>🎯 Focus from ${esc(weekLabel(f.from).replace(/, \d{4}$/, ""))}</span><p>${esc(f.text)}</p>
        ${auto ? `<small class="wr-fc-auto ${auto.ok ? "ok" : "bad"}">${auto.ok ? "✓" : "✗"} Your trades: ${esc(auto.note)}</small>` : ""}
        <small class="wr-fc-note" aria-live="polite"></small></div>
      <div class="wr-fc-ask"><span>Did you stick to it?</span><div class="wr-fc-opts" role="group" aria-label="Did you stick to your focus?">${opt("yes", "✓ Yes")}${opt("partly", "Partly")}${opt("no", "✗ No")}</div></div>
    </div>`;
  }

  /* ---------- charts from trades and daily analyses ---------- */
  async function loadCharts() {
    try {
      const [tc, ac, da] = await Promise.all([
        client().from("trade_charts").select("id,trade_id,storage_path,file_name,created_at").limit(5000),
        client().from("analysis_charts").select("id,analysis_id,storage_path,file_name,created_at").limit(5000),
        client().from("daily_analyses").select("id,analysis_date,title,market_bias").limit(5000),
      ]);
      const tradeById = new Map(state.trades.map((t) => [String(t.id), t]));
      const anById = new Map((da.data || []).map((a) => [String(a.id), a]));
      const out = [];
      (tc.data || []).forEach((c) => {
        const t = tradeById.get(String(c.trade_id));
        if (!t || !c.storage_path) return;
        out.push({ id: c.id, key: `t${c.id}`, date: t.trade_date, bucket: "trade-charts", path: c.storage_path, kind: "Trade", label: `${t.symbol || "Trade"} ${money(net(t))}`, sub: [t.setup, t.session].filter(Boolean).join(" · "), file: c.file_name || "", tone: net(t) > 0 ? "up" : net(t) < 0 ? "down" : "", order: c.created_at || "" });
      });
      (ac.data || []).forEach((c) => {
        const a = anById.get(String(c.analysis_id));
        if (!a || !c.storage_path) return;
        out.push({ id: c.id, key: `a${c.id}`, date: a.analysis_date, bucket: "analysis-charts", path: c.storage_path, kind: "Analysis", label: a.title || "Daily analysis", sub: a.market_bias ? `Bias: ${a.market_bias}` : "", file: c.file_name || "", tone: "", order: c.created_at || "" });
      });
      out.sort((x, y) => x.date.localeCompare(y.date) || x.kind.localeCompare(y.kind) || x.order.localeCompare(y.order));
      state.charts = out;
    } catch (e) {
      console.warn("Weekly review charts:", e);
      state.charts = [];
    }
  }
  const chartsOf = (ws) => state.charts.filter((c) => c.date >= ws && c.date <= addDays(ws, 6));

  async function hydrateImages(root = document) {
    const imgs = [...root.querySelectorAll("img[data-path]:not([src])")];
    if (!imgs.length) return;
    const now = Date.now();
    const need = new Map();
    for (const img of imgs) {
      const k = `${img.dataset.bucket}|${img.dataset.path}`;
      const hit = signed.get(k);
      if (hit && hit.exp > now) { img.src = hit.url; continue; }
      if (!need.has(img.dataset.bucket)) need.set(img.dataset.bucket, new Set());
      need.get(img.dataset.bucket).add(img.dataset.path);
    }
    for (const [bucket, paths] of need) {
      const list = [...paths];
      for (let i = 0; i < list.length; i += 100) {
        const { data } = await client().storage.from(bucket).createSignedUrls(list.slice(i, i + 100), 3600);
        (data || []).forEach((d) => { if (d.signedUrl) signed.set(`${bucket}|${d.path}`, { url: d.signedUrl, exp: now + 55 * 60000 }); });
      }
    }
    for (const img of root.querySelectorAll("img[data-path]:not([src])")) {
      const hit = signed.get(`${img.dataset.bucket}|${img.dataset.path}`);
      if (hit) img.src = hit.url; else img.closest(".wr-shot")?.classList.add("missing");
    }
  }

  function chartsHtml(ws) {
    const list = chartsOf(ws);
    const addBtn = `<button type="button" class="wr-add-chart" data-add-chart>${uploader?.ws === ws ? "Close" : "+ Add chart"}</button>`;
    if (!list.length) return `<div class="wr-charts"><div class="wr-charts-head"><span class="wr-flags-label">Charts</span><small>No screenshots yet</small>${addBtn}</div>${uploaderHtml(ws)}</div>`;
    const byDay = new Map();
    list.forEach((c, i) => { if (!byDay.has(c.date)) byDay.set(c.date, []); byDay.get(c.date).push({ ...c, i }); });
    const nTrade = list.filter((c) => c.kind === "Trade").length, nAn = list.length - nTrade;
    return `<div class="wr-charts">
      <div class="wr-charts-head"><span class="wr-flags-label">Charts</span><small>${list.length} screenshot${list.length === 1 ? "" : "s"}${nTrade && nAn ? ` · ${nTrade} trade · ${nAn} analysis` : ""}</small>${addBtn}</div>
      ${uploaderHtml(ws)}
      <div class="wr-charts-days">${[...byDay.entries()].map(([d, cs]) => `<div class="wr-chart-day">
          <span class="wr-chart-date">${esc(shortDate(d))}</span>
          <div class="wr-shots">${cs.map((c) => `<div class="wr-shot-wrap ${confirmDel === c.key ? "confirming" : ""} ${deleting.has(c.key) ? "deleting" : ""}">
              <button type="button" class="wr-shot" data-shot="${c.i}" title="${esc(`${c.kind}: ${c.label}`)}">
                <img data-bucket="${esc(c.bucket)}" data-path="${esc(c.path)}" alt="${esc(`${c.kind} chart, ${shortDate(c.date)}`)}" loading="lazy" decoding="async">
                <em class="${c.kind === "Trade" ? "k-trade" : "k-an"}">${c.kind}</em>
              </button>
              <button type="button" class="wr-shot-del" data-del-chart="${esc(c.key)}" title="Delete chart" aria-label="Delete this chart">×</button>
              ${confirmDel === c.key ? `<div class="wr-shot-confirm" role="alertdialog" aria-label="Delete chart?"><strong>Delete chart?</strong><small>Removed everywhere</small><div><button type="button" data-del-no>Cancel</button><button type="button" class="go" data-del-yes="${esc(c.key)}">Delete</button></div></div>` : ""}
              ${deleting.has(c.key) ? `<div class="wr-shot-confirm"><strong>Deleting…</strong></div>` : ""}
            </div>`).join("")}</div>
        </div>`).join("")}</div>
    </div>`;
  }

  /* ---------- add charts (synced to calendar + daily analysis) ---------- */
  function defaultDay(ws) {
    const w = weekOf(ws);
    const today = isoOf(new Date());
    if (today >= ws && today <= addDays(ws, 6) && w?.list.some((t) => t.trade_date === today)) return today;
    const traded = w?.list.map((t) => t.trade_date).sort() || [];
    return traded[traded.length - 1] || (today >= ws && today <= addDays(ws, 6) ? today : ws);
  }
  function uploaderHtml(ws) {
    if (uploader?.ws !== ws) return "";
    const u = uploader;
    const trades = state.trades.filter((t) => t.trade_date === u.day);
    const dayBtn = (i) => {
      const iso = addDays(ws, i);
      const n = state.trades.filter((t) => t.trade_date === iso).length;
      return `<button type="button" data-up-day="${iso}" aria-pressed="${u.day === iso}"><b>${DAYS[i]}</b><small>${dateOf(iso).getDate()}${n ? ` · ${n} trade${n === 1 ? "" : "s"}` : ""}</small></button>`;
    };
    const target = (val, label, sub) => `<button type="button" data-up-target="${esc(val)}" aria-pressed="${String(u.target) === String(val)}"><b>${label}</b>${sub ? `<small>${sub}</small>` : ""}</button>`;
    const an = state.charts.find((c) => c.kind === "Analysis" && c.date === u.day);
    return `<div class="wr-uploader" data-uploader>
      <div class="wr-up-row"><span class="wr-up-label">1 · Day</span><div class="wr-up-days">${DAYS.map((_, i) => dayBtn(i)).join("")}</div></div>
      <div class="wr-up-row"><span class="wr-up-label">2 · Attach to</span><div class="wr-up-targets">
        ${target("analysis", "📊 Daily analysis", an ? "Adds to this day's analysis" : "Creates this day's analysis")}
        ${trades.map((t) => target(t.id, esc(`${t.symbol || "Trade"} ${money(net(t))}`), esc([t.setup, t.session].filter(Boolean).join(" · ")))).join("")}
      </div></div>
      <div class="wr-up-row"><span class="wr-up-label">3 · Images</span>
        <label class="wr-drop" data-drop>
          <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-up-file>
          <strong>Drop charts here, click to choose, or paste (Ctrl+V)</strong><small>PNG, JPG, WebP or GIF · up to 8 MB each · original quality kept</small>
        </label>
      </div>
      ${u.files.length ? `<ul class="wr-up-files">${u.files.map((f, i) => `<li><img src="${f.preview}" alt=""><span>${esc(f.file.name)}</span><small>${(f.file.size / 1048576).toFixed(1)} MB</small><button type="button" data-up-remove="${i}" aria-label="Remove">×</button></li>`).join("")}</ul>` : ""}
      ${u.error ? `<p class="wr-up-error">${esc(u.error)}</p>` : ""}
      <div class="wr-up-actions"><span class="wr-up-note">Shows on ${esc(shortDate(u.day))} in your calendar${u.target === "analysis" ? " and Daily analysis" : " under that trade"}.</span>
        <button type="button" class="wr-cancel" data-up-cancel>Cancel</button>
        <button type="button" class="wr-save" data-up-save ${!u.files.length || u.busy ? "disabled" : ""}>${u.busy ? esc(u.busy) : `Add ${u.files.length || ""} chart${u.files.length === 1 ? "" : "s"}`}</button></div>
    </div>`;
  }
  function addFiles(fileList) {
    if (!uploader) return;
    const bad = [];
    [...fileList].forEach((file) => {
      if (!ALLOWED.has(file.type)) return bad.push(`${file.name || "Pasted image"} isn't a PNG, JPG, WebP or GIF`);
      if (file.size > MAX_SIZE) return bad.push(`${file.name} is larger than 8 MB`);
      if (!file.name || file.name === "image.png") file = new File([file], `chart-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${file.type.split("/")[1] || "png"}`, { type: file.type });
      uploader.files.push({ file, preview: URL.createObjectURL(file) });
    });
    uploader.error = bad.join(" · ");
    rerenderWeek(uploader.ws);
  }
  function rerenderWeek(ws) {
    const card = document.querySelector(`.wr-card[data-week="${ws}"]`);
    if (card) rerenderCard(card);
  }
  async function uploadCharts() {
    const u = uploader;
    if (!u || !u.files.length || u.busy) return;
    const { data: authData } = await client().auth.getSession();
    const uid = authData?.session?.user?.id;
    if (!uid) { u.error = "Please sign in again."; rerenderWeek(u.ws); return; }
    try {
      let analysisId = null, bucket, table, parentCol, parentId, kindLabel;
      if (u.target === "analysis") {
        u.busy = "Preparing…"; rerenderWeek(u.ws);
        const { data: existing, error: e1 } = await client().from("daily_analyses").select("id,analysis_date,title,market_bias").eq("analysis_date", u.day).order("id", { ascending: false }).limit(1);
        if (e1) throw e1;
        let row = existing?.[0];
        if (!row) {
          const { data, error } = await client().from("daily_analyses").insert({ analysis_date: u.day, title: "Daily market review", market_bias: "Neutral", notes: "", updated_at: new Date().toISOString() }).select("id,analysis_date,title,market_bias").single();
          if (error) throw error;
          row = data;
        }
        analysisId = row.id;
        bucket = "analysis-charts"; table = "analysis_charts"; parentCol = "analysis_id"; parentId = row.id; kindLabel = { kind: "Analysis", label: row.title || "Daily analysis", sub: row.market_bias ? `Bias: ${row.market_bias}` : "", tone: "" };
      } else {
        const t = state.trades.find((x) => String(x.id) === String(u.target));
        if (!t) throw new Error("Pick a trade or Daily analysis.");
        bucket = "trade-charts"; table = "trade_charts"; parentCol = "trade_id"; parentId = t.id;
        kindLabel = { kind: "Trade", label: `${t.symbol || "Trade"} ${money(net(t))}`, sub: [t.setup, t.session].filter(Boolean).join(" · "), tone: net(t) > 0 ? "up" : net(t) < 0 ? "down" : "" };
      }
      let done = 0;
      for (const f of [...u.files]) {
        u.busy = `Uploading ${done + 1} of ${u.files.length + done}…`; rerenderWeek(u.ws);
        const ext = (f.file.name.split(".").pop() || "png").replace(/[^a-zA-Z0-9]/g, "") || "png";
        const path = `${uid}/${parentId}/${crypto.randomUUID()}.${ext}`;
        const up = await client().storage.from(bucket).upload(path, f.file, { contentType: f.file.type, upsert: false });
        if (up.error) throw up.error;
        const { data: rec, error } = await client().from(table).insert({ [parentCol]: parentId, storage_path: path, file_name: f.file.name }).select("id,created_at").single();
        if (error) { await client().storage.from(bucket).remove([path]); throw error; }
        state.charts.push({ id: rec.id, key: `${kindLabel.kind[0].toLowerCase()}${rec.id}`, date: u.day, bucket, path, file: f.file.name, order: rec.created_at || new Date().toISOString(), ...kindLabel });
        signed.set(`${bucket}|${path}`, { url: f.preview, exp: Date.now() + 50 * 60000 });
        u.files.shift();
        done++;
      }
      state.charts.sort((x, y) => x.date.localeCompare(y.date) || x.kind.localeCompare(y.kind) || x.order.localeCompare(y.order));
      const ws = u.ws;
      uploader = null;
      if (bucket === "analysis-charts") window.dispatchEvent(new CustomEvent("gj:analyses-changed", { detail: { date: analysisId } }));
      else tradeChartsAdded = true;
      rerenderWeek(ws);
      toastMsg(`${done} chart${done === 1 ? "" : "s"} added`, `${shortDate(u.day)} · ${kindLabel.kind === "Trade" ? kindLabel.label : "Daily analysis"}`);
    } catch (e) {
      u.busy = "";
      u.error = `Couldn't upload: ${e.message || e}`;
      rerenderWeek(u.ws);
    }
  }
  async function deleteChart(key, card) {
    const c = state.charts.find((x) => x.key === key);
    if (!c || deleting.has(key)) return;
    confirmDel = "";
    deleting.add(key);
    rerenderCard(card);
    try {
      const table = c.bucket === "trade-charts" ? "trade_charts" : "analysis_charts";
      const rm = await client().storage.from(c.bucket).remove([c.path]);
      if (rm.error) throw rm.error;
      const { error } = await client().from(table).delete().eq("id", c.id);
      if (error) throw error;
      state.charts = state.charts.filter((x) => x.key !== key);
      signed.delete(`${c.bucket}|${c.path}`);
      if (c.bucket === "trade-charts") tradeChartsAdded = true; // calendar keeps its own copy of trade charts
      window.dispatchEvent(new CustomEvent("gj:analyses-changed"));
      toastMsg("Chart deleted", `${shortDate(c.date)} · ${c.kind === "Trade" ? c.label : "Daily analysis"}`);
    } catch (e) {
      toastMsg("Couldn't delete the chart", e.message || String(e));
    } finally {
      deleting.delete(key);
      const fresh = card.isConnected ? card : document.querySelector(`.wr-card[data-week="${weekStart(c.date)}"]`);
      rerenderCard(fresh);
    }
  }
  function toastMsg(title, detail) {
    const el = document.createElement("div");
    el.className = "goals-toast backup-toast";
    el.innerHTML = `<span>✓</span><div><strong>${esc(title)}</strong><small>${esc(detail)}</small></div>`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }
  // paste a screenshot straight into the open uploader
  document.addEventListener("paste", (e) => {
    if (!uploader || currentView !== VIEW) return;
    const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (files.length) { e.preventDefault(); addFiles(files); }
  });

  /* lightbox: the shared chart viewer (chart-viewer.js) */
  function openLightbox(ws, index) {
    const list = chartsOf(ws).map((c) => ({ ...c, url: (signed.get(`${c.bucket}|${c.path}`)?.exp || 0) > Date.now() ? signed.get(`${c.bucket}|${c.path}`).url : "" }));
    window.greensJournalChartViewer?.open(list, index);
  }

  function weeks() {
    const map = new Map();
    for (const t of state.trades) {
      const ws = weekStart(t.trade_date);
      if (!map.has(ws)) map.set(ws, []);
      map.get(ws).push(t);
    }
    // Only weeks with trades are listed. A week that already has a written review stays, so no review is ever hidden.
    for (const [ws, r] of state.reviews) if (!map.has(ws) && (r.worked || r.stop_doing || r.focus)) map.set(ws, []);
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([ws, list]) => ({ ws, list, s: statsOf(ws, list) }));
  }

  function statsOf(ws, list) {
    const nets = list.map(net);
    const total = nets.reduce((a, n) => a + n, 0);
    const wins = nets.filter((n) => n > 0).length, losses = nets.filter((n) => n < 0).length;
    const days = DAYS.map((_, i) => {
      const iso = addDays(ws, i);
      const ts = list.filter((t) => t.trade_date === iso);
      return { iso, pnl: ts.reduce((a, t) => a + net(t), 0), n: ts.length, worst: Math.min(0, ...ts.map(net)) };
    });
    const traded = days.filter((d) => d.n);
    const best = list.reduce((a, t) => (!a || net(t) > net(a) ? t : a), null);
    const worst = list.reduce((a, t) => (!a || net(t) < net(a) ? t : a), null);
    const tagCount = new Map();
    list.forEach((t) => tagsOf(t).forEach((m) => tagCount.set(m, (tagCount.get(m) || 0) + 1)));
    const broken = list.filter((t) => t.rules_followed === false).length;
    const lim = limitsNow();
    const limitDays = lim ? traded.filter((d) => (lim.daily > 0 && d.pnl <= -lim.daily) || (lim.perTrade > 0 && d.worst <= -lim.perTrade) || (lim.maxTrades > 0 && d.n > lim.maxTrades)) : [];
    const setups = new Map();
    list.forEach((t) => { if (t.setup) setups.set(t.setup, (setups.get(t.setup) || 0) + net(t)); });
    const bestSetup = [...setups.entries()].sort((a, b) => b[1] - a[1])[0] || null;
    const busiest = traded.reduce((a, d) => (!a || d.n > a.n ? d : a), null);
    return {
      total, count: list.length, wins, losses, winRate: wins + losses ? (wins / (wins + losses)) * 100 : 0,
      days, traded: traded.length, green: traded.filter((d) => d.pnl > 0).length,
      best, worst, tags: [...tagCount.entries()].sort((a, b) => b[1] - a[1]), broken, limitDays, lim, bestSetup, busiest,
      flags: broken + limitDays.length + [...tagCount.values()].reduce((a, n) => a + n, 0),
    };
  }

  /* ---------- suggestions ---------- */
  function suggestions(s) {
    const worked = [], stop = [], focus = [];
    if (s.best && net(s.best) > 0) worked.push(`Best trade ${money(net(s.best))} on ${s.best.symbol || "my setup"}${s.best.setup ? ` (${s.best.setup})` : ""}`);
    if (s.green) worked.push(`${s.green} green day${s.green === 1 ? "" : "s"} out of ${s.traded}`);
    if (s.count && s.broken === 0) worked.push("Followed my rules on every trade");
    if (s.count && !s.limitDays.length && s.lim) worked.push("Stayed inside my loss limits");
    if (s.bestSetup && s.bestSetup[1] > 0) worked.push(`${s.bestSetup[0]} made ${money(s.bestSetup[1])}`);
    s.tags.slice(0, 3).forEach(([tag, n]) => stop.push(`${tag}${n > 1 ? ` (${n}×)` : ""}`));
    if (s.limitDays.length) stop.push("Trading on after hitting my loss limit");
    if (s.worst && net(s.worst) < 0 && s.lim?.perTrade > 0 && -net(s.worst) > s.lim.perTrade) stop.push(`Letting one loss reach ${money(net(s.worst))}`);
    if (s.busiest && s.busiest.n >= 3) stop.push(`Overtrading (${s.busiest.n} trades on ${dateOf(s.busiest.iso).toLocaleDateString("en-US", { weekday: "long" })})`);
    if (s.broken) stop.push(`Breaking my rules (${s.broken} trade${s.broken === 1 ? "" : "s"})`);
    if (s.busiest && s.busiest.n >= 3) focus.push("Max 2 trades a day");
    if (s.lim?.daily > 0) focus.push(`Stop for the day at −${money(s.lim.daily, false)}`);
    else if (s.total < 0) focus.push("Set a daily loss limit and respect it");
    if (s.bestSetup && s.bestSetup[1] > 0) focus.push(`Only take ${s.bestSetup[0]} setups`);
    if (s.tags[0]) focus.push(`Zero ${s.tags[0][0]} trades`);
    focus.push("Only A+ setups, wait for confirmation");
    const uniq = (a) => [...new Set(a)].slice(0, 4);
    return { worked: uniq(worked), stop_doing: uniq(stop), focus: uniq(focus) };
  }

  /* ---------- saving ---------- */
  function setStatus(card, text, bad = false) {
    const el = card?.querySelector(".wr-status");
    if (el) { el.textContent = text; el.classList.toggle("bad", bad); }
  }
  function queueSave(ws, card, delay = 800) {
    clearTimeout(timers.get(ws));
    setStatus(card, "Editing…");
    timers.set(ws, setTimeout(() => saveReview(ws, card), delay));
  }
  async function saveReview(ws, card) {
    timers.delete(ws);
    const val = (n) => card.querySelector(`[name="${n}"]`)?.value.trim() || null;
    const rating = Number(card.querySelector("[data-rating]")?.dataset.rating) || null;
    const row = { user_id: state.userId, week_start: ws, worked: val("worked"), stop_doing: val("stop_doing"), focus: val("focus"), rating, updated_at: new Date().toISOString() };
    if (!row.worked && !row.stop_doing && !row.focus && !row.rating && !state.reviews.has(ws)) { setStatus(card, ""); return; }
    setStatus(card, "Saving…");
    const { data, error } = await client().from(TABLE).upsert(row, { onConflict: "user_id,week_start" }).select().single();
    if (error) { setStatus(card, `Couldn't save: ${error.message}`, true); return; }
    state.reviews.set(ws, data || row);
    setStatus(card, `Saved ✓ ${new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`);
    refreshHeader(card, ws);
    refreshSummary();
  }

  async function updateTrade(id, patch, card) {
    const t = state.trades.find((x) => String(x.id) === String(id));
    if (!t) return;
    const before = { rules_followed: t.rules_followed, mistakes: t.mistakes };
    Object.assign(t, patch);
    rerenderCard(card);
    const flagStatus = card.querySelector(".wr-flag-status");
    if (flagStatus) flagStatus.textContent = "Saving…";
    const { error } = await client().from("trades").update(patch).eq("id", t.id);
    const s2 = card.isConnected ? card : document.querySelector(`.wr-card[data-week="${weekStart(t.trade_date)}"]`);
    const fs = s2?.querySelector(".wr-flag-status");
    if (error) {
      Object.assign(t, before);
      rerenderCard(s2);
      const fs2 = s2?.querySelector(".wr-flag-status");
      if (fs2) { fs2.textContent = `Couldn't update: ${error.message}`; fs2.classList.add("bad"); }
      return;
    }
    if (fs) { fs.textContent = "Saved to trade ✓"; fs.classList.remove("bad"); }
  }

  /* ---------- rendering ---------- */
  function dayStrip(s) {
    const max = Math.max(1, ...s.days.map((d) => Math.abs(d.pnl)));
    return `<div class="wr-strip" aria-label="Daily P&amp;L">${s.days.map((d, i) => {
      const h = d.n ? Math.max(8, (Math.abs(d.pnl) / max) * 100) : 0;
      const cls = !d.n ? "none" : d.pnl > 0.004 ? "up" : d.pnl < -0.004 ? "down" : "flat";
      return `<div class="wr-day ${cls} ${i > 4 ? "wknd" : ""}" title="${esc(shortDate(d.iso))}${d.n ? ` · ${money(d.pnl)} · ${d.n} trade${d.n === 1 ? "" : "s"}` : " · no trades"}">
        <div class="wr-day-bar"><i style="height:${h.toFixed(0)}%"></i></div>
        <b>${d.n ? esc(shortMoney(d.pnl)) : "·"}</b><span>${DAYS[i].slice(0, 2)}</span></div>`;
    }).join("")}</div>`;
  }

  function flagChips(s) {
    const chips = [];
    if (s.broken) chips.push(`<span class="wr-flag red">✗ ${s.broken} rule break${s.broken === 1 ? "" : "s"}</span>`);
    if (s.limitDays.length) chips.push(`<span class="wr-flag red">⛔ ${s.limitDays.length} limit day${s.limitDays.length === 1 ? "" : "s"}</span>`);
    s.tags.forEach(([tag, n]) => chips.push(`<span class="wr-flag amber">${esc(tag)}${n > 1 ? ` ×${n}` : ""}</span>`));
    if (!chips.length) chips.push(s.count ? `<span class="wr-flag green">✓ Clean week</span>` : `<span class="wr-flag quiet">No trades</span>`);
    return chips.join("");
  }

  function headerInner(w) {
    const r = state.reviews.get(w.ws);
    const isCurrent = w.ws === thisWeek();
    const rating = r?.rating || 0;
    const complete = r && (r.worked || r.stop_doing || r.focus);
    const chip = complete ? `<span class="wr-chip done">✓ Reviewed</span>` : w.s.count ? `<span class="wr-chip todo">${isCurrent ? "In progress" : "Needs review"}</span>` : `<span class="wr-chip quiet">No trades</span>`;
    const fc = focusChecks[w.ws];
    const fcChip = fc ? `<span class="wr-chip fc-${fc}" title="Last week's focus">🎯 ${fc === "yes" ? "Kept" : fc === "partly" ? "Partly" : "Missed"}</span>` : "";
    return `<div><p>${isCurrent ? "THIS WEEK" : w.ws === lastWeek() ? "LAST WEEK" : "WEEK OF"}</p><h3>${esc(weekLabel(w.ws))}</h3></div>
      <div class="wr-head-right">${fcChip}${rating ? `<span class="wr-score" title="Discipline ${rating}/5">${"★".repeat(rating)}<i>${"★".repeat(5 - rating)}</i></span>` : ""}${chip}<button type="button" class="wr-caret" aria-label="${state.reviews && openWeek === w.ws ? "Collapse week" : "Expand week"}" aria-expanded="${openWeek === w.ws}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5 12 15l5.5-5.5"/></svg></button></div>`;
  }

  function tradeRow(t) {
    const tags = tagsOf(t);
    const n = net(t);
    const ok = t.rules_followed !== false;
    return `<li class="wr-trade" data-trade="${esc(t.id)}">
      <div class="wr-trade-main">
        <span class="wr-trade-day">${esc(dateOf(t.trade_date).toLocaleDateString("en-US", { weekday: "short", day: "numeric" }))}</span>
        <div class="wr-trade-name"><strong>${esc(t.symbol || "Trade")}</strong><small>${esc([t.setup, t.session].filter(Boolean).join(" · "))}</small></div>
        <b class="${n > 0.004 ? "up" : n < -0.004 ? "down" : ""}">${esc(money(n))}</b>
        <button type="button" class="wr-rules ${ok ? "ok" : "bad"}" data-rules aria-pressed="${ok}" title="Tap to switch">${ok ? "✓ Rules followed" : "✗ Rules broken"}</button>
      </div>
      <div class="wr-tags">
        ${tagsOpen.has(String(t.id))
          ? TAGS.concat(tags.filter((x) => !TAGS.includes(x))).map((tag) => `<button type="button" data-tag="${esc(tag)}" aria-pressed="${tags.includes(tag)}">${esc(tag)}</button>`).join("") + `<button type="button" class="wr-tag-toggle" data-tags-toggle>Done</button>`
          : (tags.length ? tags.map((tag) => `<button type="button" data-tag="${esc(tag)}" aria-pressed="true" title="Tap to remove">${esc(tag)} ×</button>`).join("") : `<span class="wr-no-tags">No mistakes tagged</span>`) + `<button type="button" class="wr-tag-toggle" data-tags-toggle>+ Tag</button>`}
      </div>
    </li>`;
  }

  function cardInner(w, expanded) {
    const r = state.reviews.get(w.ws) || {};
    const s = w.s;
    const tone = s.total > 0.004 ? "up" : s.total < -0.004 ? "down" : "";
    const summary = `${focusCheckHtml(w)}<div class="wr-summary">
        ${dayStrip(s)}
        <div class="wr-kpis">
          <div><span>Net P&amp;L</span><strong class="${tone}">${esc(money(s.total))}</strong></div>
          <div><span>Trades</span><strong>${s.count}</strong></div>
          <div><span>Win rate</span><strong>${s.count ? `${s.winRate.toFixed(0)}%` : "—"}</strong></div>
          <div><span>Green days</span><strong>${s.traded ? `${s.green}/${s.traded}` : "—"}</strong></div>
        </div>
      </div>
      <div class="wr-flags-row"><span class="wr-flags-label">Discipline flags</span><div class="wr-flags">${flagChips(s)}</div>${s.count && !expanded ? `<button type="button" class="wr-link" data-open>Edit flags</button>` : ""}</div>
      ${chartsHtml(w.ws)}`;
    if (!expanded) {
      const answers = r.worked || r.stop_doing || r.focus ? `<div class="wr-answers">
          ${r.worked ? `<div><span>What worked</span><p>${esc(r.worked)}</p></div>` : ""}
          ${r.stop_doing ? `<div><span>Stop doing</span><p>${esc(r.stop_doing)}</p></div>` : ""}
          ${r.focus ? `<div class="focus"><span>Focus for next week</span><p>${esc(r.focus)}</p></div>` : ""}
        </div>` : "";
      return `<header class="wr-head" data-toggle>${headerInner(w)}</header>${summary}${answers}${s.count || answers || chartsOf(w.ws).length ? `<button type="button" class="wr-start" data-open>${answers ? "Edit review" : w.ws === thisWeek() ? "Start this week's review" : "Write this week's review"} →</button>` : ""}`;
    }
    const sug = suggestions(s);
    const field = (name, label, icon, rows, ph) => `<label class="wr-q"><span>${icon} ${label}</span>
        <textarea name="${name}" rows="${rows}" placeholder="${ph}">${esc(r[name] || "")}</textarea>
        ${sug[name].length ? `<div class="wr-sugs">${sug[name].map((x) => `<button type="button" data-sug="${name}" data-text="${esc(x)}">+ ${esc(x)}</button>`).join("")}</div>` : ""}
      </label>`;
    const rating = r.rating || 0;
    return `<header class="wr-head" data-toggle>${headerInner(w)}</header>${summary}
      <div class="wr-edit">
        <div class="wr-review">
          <h4>Your review <small>Tap a suggestion to add it, or write your own.</small></h4>
          ${field("worked", "What worked this week?", "✅", 3, "Setups, timing, habits to keep…")}
          ${field("stop_doing", "What should I stop doing?", "🛑", 3, "Mistakes, forced trades, rule breaks…")}
          ${field("focus", "One focus for next week", "🎯", 2, "One clear, checkable goal")}
          <div class="wr-rating-row"><span>Discipline score</span><div class="wr-rating" data-rating="${rating}" role="radiogroup" aria-label="Discipline score">${[1, 2, 3, 4, 5].map((n) => `<button type="button" role="radio" aria-checked="${n <= rating}" data-rate="${n}" title="${["", "Poor", "Weak", "OK", "Good", "Excellent"][n]}">★</button>`).join("")}<em>${["Tap to rate", "Poor", "Weak", "OK", "Good", "Excellent"][rating]}</em></div></div>
        </div>
        <div class="wr-discipline">
          <h4>Trades &amp; flags <small class="wr-flag-status" aria-live="polite">Tap to update. Changes save to the trade.</small></h4>
          ${w.list.length ? `<ul class="wr-trades">${w.list.map(tradeRow).join("")}</ul>` : `<p class="wr-empty">No trades this week.</p>`}
        </div>
      </div>
      <footer class="wr-foot"><span class="wr-status" aria-live="polite">${state.reviews.has(w.ws) ? "Autosaves as you type" : "Autosaves as you type"}</span><button type="button" class="wr-done" data-close>Done</button></footer>`;
  }

  function cardHtml(w, expanded) {
    return `<article class="wr-card ${expanded ? "open" : ""} ${w.ws === thisWeek() ? "current" : ""}" data-week="${w.ws}">${cardInner(w, expanded)}</article>`;
  }

  function weekOf(ws) { return weeks().find((w) => w.ws === ws); }
  function rerenderCard(card) {
    if (!card?.isConnected) return;
    const w = weekOf(card.dataset.week);
    if (!w) return;
    const open = card.classList.contains("open");
    // keep typed text if the form is open
    const keep = open ? Object.fromEntries(["worked", "stop_doing", "focus"].map((n) => [n, card.querySelector(`[name="${n}"]`)?.value])) : null;
    const scroll = card.querySelector(".wr-trades")?.scrollTop;
    card.innerHTML = cardInner(w, open);
    if (keep) Object.entries(keep).forEach(([n, v]) => { const el = card.querySelector(`[name="${n}"]`); if (el && v !== undefined) el.value = v; });
    if (scroll) card.querySelector(".wr-trades").scrollTop = scroll;
    hydrateImages(card);
    refreshSummary();
  }
  function refreshHeader(card, ws) {
    const w = weekOf(ws);
    const head = card?.querySelector(".wr-head");
    if (w && head) head.innerHTML = headerInner(w);
  }

  /* ---------- week map (calendar-style overview) ---------- */
  function weekMapHtml(all) {
    const traded = all.filter((w) => w.list.length);
    if (!traded.length) return "";
    const byWs = new Map(all.map((w) => [w.ws, w]));
    const monthOf = (ws) => { const d = dateOf(addDays(ws, 3)); return { y: d.getFullYear(), m: d.getMonth() }; }; // a week belongs to the month of its Thursday
    const first = monthOf(traded[traded.length - 1].ws);
    const nowM = monthOf(thisWeek());
    const max = Math.max(1, ...traded.map((w) => Math.abs(w.s.total)));
    const rows = [];
    for (let y = nowM.y, m = nowM.m; y > first.y || (y === first.y && m >= first.m); m--) {
      if (m < 0) { m = 12; y--; continue; } // 12 because the loop's m-- runs next, landing on December
      // every Monday whose week's Thursday is in this month
      const firstDay = new Date(y, m, 1, 12);
      let ws = weekStart(isoOf(firstDay));
      if (monthOf(ws).m !== m) ws = addDays(ws, 7);
      const tiles = [];
      while (monthOf(ws).m === m && monthOf(ws).y === y) {
        if (ws > thisWeek()) break;
        tiles.push(ws);
        ws = addDays(ws, 7);
      }
      const weeksIn = tiles.map((x) => byWs.get(x)).filter((w) => w && w.list.length);
      const tot = weeksIn.reduce((a, w) => a + w.s.total, 0);
      rows.push(`<div class="wm-row">
        <div class="wm-month"><strong>${new Date(y, m, 1).toLocaleDateString("en-US", { month: "short" })}</strong><span>${y}</span>${weeksIn.length ? `<b class="${tot > 0.004 ? "up" : tot < -0.004 ? "down" : ""}">${esc(shortMoney(tot))}</b>` : ""}</div>
        <div class="wm-tiles">${tiles.map((x) => {
          const w = byWs.get(x);
          const a = dateOf(x), e = dateOf(addDays(x, 6));
          const range = `${a.getDate()}–${e.getMonth() !== a.getMonth() ? e.toLocaleDateString("en-US", { month: "short", day: "numeric" }) : e.getDate()}`;
          if (!w || !w.list.length) return `<div class="wm-tile empty" title="${esc(weekLabel(x))} · no trades"><span>${esc(range)}</span><b>—</b></div>`;
          const v = w.s.total;
          const k = Math.min(1, Math.abs(v) / max);
          const tone = v > 0.004 ? "up" : v < -0.004 ? "down" : "flat";
          const done = isDone(x), fc = focusChecks[x];
          const marks = `${done ? `<i class="wm-done" title="Reviewed">✓</i>` : `<i class="wm-todo" title="Needs review"></i>`}${fc === "yes" ? `<i class="wm-focus" title="Focus kept">🎯</i>` : ""}`;
          return `<button type="button" class="wm-tile ${tone} ${x === thisWeek() ? "now" : ""} ${x === openWeek ? "open" : ""}" style="--k:${(0.18 + k * 0.62).toFixed(2)}" data-go-week="${x}" title="${esc(`${weekLabel(x)} · ${money(v)} · ${w.s.count} trade${w.s.count === 1 ? "" : "s"}${done ? " · reviewed" : " · needs review"}`)}">
            <span>${esc(range)}</span><b>${esc(shortMoney(v))}</b><small>${w.s.count}T</small><em>${marks}</em></button>`;
        }).join("")}</div>
      </div>`);
    }
    return `<section class="wr-map" aria-label="Week map">
      <div class="wm-head"><div><p>WEEK MAP</p><h3>Pick a week</h3></div>
        <div class="wm-legend"><span><i class="lg up"></i>Up week</span><span><i class="lg down"></i>Down week</span><span><i class="lg empty"></i>No trades</span><span><i class="wm-done">✓</i>Reviewed</span><span><i class="wm-todo"></i>To review</span></div></div>
      <div class="wm-rows">${rows.join("")}</div>
    </section>`;
  }

  function summaryHtml(all) {
    const withTrades = all.filter((w) => w.list.length && w.ws !== thisWeek());
    const reviewed = [...state.reviews.values()].filter((r) => r.worked || r.stop_doing || r.focus).length;
    const due = withTrades.filter((w) => { const r = state.reviews.get(w.ws); return !(r && (r.worked || r.stop_doing || r.focus)); });
    let streak = 0;
    for (const w of withTrades) { const r = state.reviews.get(w.ws); if (r && (r.worked || r.stop_doing || r.focus)) streak++; else break; }
    const ratings = [...state.reviews.values()].map((r) => r.rating).filter(Boolean);
    const avg = ratings.length ? ratings.reduce((a, n) => a + n, 0) / ratings.length : 0;
    const next = due[0] || all.find((w) => w.ws === thisWeek() && w.list.length);
    const fcVals = Object.values(focusChecks);
    const fcStat = { total: fcVals.length, kept: fcVals.filter((v) => v === "yes").length, rate: fcVals.length ? (fcVals.reduce((a, v) => a + (v === "yes" ? 1 : v === "partly" ? 0.5 : 0), 0) / fcVals.length) * 100 : 0 };
    const lastFocus = [...state.reviews.values()].sort((a, b) => b.week_start.localeCompare(a.week_start)).find((r) => r.focus);
    return `
      <section class="wr-hero">
        <div class="wr-hero-main">
          <p>WEEKLY REVIEW</p>
          <h2>${next ? (next.ws === thisWeek() ? "Wrap up this week" : `Review ${esc(weekLabel(next.ws))}`) : "You're all caught up"}</h2>
          <span>${next ? `${next.s.count} trade${next.s.count === 1 ? "" : "s"} · ${esc(money(next.s.total))} · ${next.s.flags} flag${next.s.flags === 1 ? "" : "s"}. Three quick answers, saved as you type.` : "Every trading week has a review. Nice work."}</span>
          ${next ? `<button type="button" class="wr-hero-cta" data-go="${next.ws}">Start review →</button>` : ""}
        </div>
        <div class="wr-hero-stats">
          <div><strong>${reviewed}</strong><span>reviewed</span></div>
          <div><strong>${all.filter((w) => w.list.length && !isDone(w.ws)).length}</strong><span>to review</span></div>
          <div><strong>${streak}</strong><span>week streak</span></div>
          <div><strong>${avg ? avg.toFixed(1) : "—"}</strong><span>avg discipline</span></div>
          <div><strong>${fcStat.total ? `${fcStat.kept}/${fcStat.total}` : "—"}</strong><span>focus kept</span></div>
          <div><strong>${fcStat.total ? `${Math.round(fcStat.rate)}%` : "—"}</strong><span>follow-through</span></div>
        </div>
      </section>
      ${lastFocus ? `<div class="wr-focus-banner"><span>🎯 Your current focus</span><p>${esc(lastFocus.focus)}</p><small>From ${esc(weekLabel(lastFocus.week_start))}</small></div>` : ""}
      ${weekMapHtml(all)}`;
  }
  function refreshSummary() {
    const box = document.querySelector(".review-page .wr-top");
    if (box) box.innerHTML = summaryHtml(weeks());
  }

  function setupHtml() {
    return `<article class="wr-card wr-setup">
      <div class="wr-setup-in"><p class="wr-kicker">ONE-TIME SETUP</p><h3>Turn on weekly reviews</h3>
      <p class="wr-muted">Weekly reviews need their own private table in your Greens Journal database so they save to your account. It takes about a minute:</p>
      <ol class="wr-steps">
        <li>Open your <a href="https://supabase.com/dashboard/project/${PROJECT_REF}/sql/new" target="_blank" rel="noopener">Supabase SQL editor ↗</a>.</li>
        <li>Click <strong>Copy setup code</strong>, paste it into the editor and press <strong>Run</strong>.</li>
        <li>Come back and click <strong>Check again</strong>.</li>
      </ol>
      <div class="wr-setup-actions"><button type="button" class="wr-hero-cta" data-copy-sql>Copy setup code</button><button type="button" class="wr-done" data-recheck>Check again</button><span class="wr-copied" aria-live="polite"></span></div>
      <details class="wr-sql"><summary>Show the setup code</summary><pre>${esc(SETUP_SQL)}</pre></details></div>
    </article>`;
  }

  function render() {
    const wsEl = document.querySelector(".workspace");
    if (!wsEl || currentView !== VIEW) return;
    wsEl.classList.add("review-active");
    let page = wsEl.querySelector(".review-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "review-page";
      page.addEventListener("click", onClick);
      page.addEventListener("input", onInput);
      page.addEventListener("change", (e) => { if (e.target.matches("[data-up-file]")) { addFiles(e.target.files); e.target.value = ""; } });
      page.addEventListener("dragover", (e) => { const z = e.target.closest("[data-drop]"); if (z) { e.preventDefault(); z.classList.add("over"); } });
      page.addEventListener("dragleave", (e) => { e.target.closest("[data-drop]")?.classList.remove("over"); });
      page.addEventListener("drop", (e) => { const z = e.target.closest("[data-drop]"); if (z) { e.preventDefault(); addFiles(e.dataTransfer.files); } });
      wsEl.appendChild(page);
    }
    let body;
    if (state.status === "loading" || state.status === "idle") body = `<div class="wr-loading"><i></i>Loading your weeks…</div>`;
    else if (state.status === "signed-out") body = `<div class="wr-loading">Sign in to see your weekly reviews.</div>`;
    else if (state.status === "error") body = `<div class="wr-loading bad">Couldn't load reviews: ${esc(state.error)} <button type="button" class="wr-done" data-recheck>Try again</button></div>`;
    else if (state.status === "setup") body = setupHtml();
    else {
      const all = weeks();
      if (openWeek === null) {
        const lw = all.find((w) => w.ws === lastWeek());
        const r = lw && state.reviews.get(lw.ws);
        openWeek = lw && lw.list.length && !(r && (r.worked || r.stop_doing || r.focus)) ? lw.ws : "";
      }
      const counts = {
        all: all.length,
        todo: all.filter((w) => w.list.length && !isDone(w.ws)).length,
        done: all.filter((w) => isDone(w.ws)).length,
      };
      const filtered = all.filter((w) => filter === "all" || (filter === "todo" ? w.list.length && !isDone(w.ws) : isDone(w.ws)));
      const list = showAll ? filtered : filtered.slice(0, 8);
      const groups = [];
      for (const w of list) {
        const key = dateOf(addDays(w.ws, 3)).toLocaleDateString("en-US", { month: "long", year: "numeric" });
        let g = groups[groups.length - 1];
        if (!g || g.key !== key) { g = { key, weeks: [] }; groups.push(g); }
        g.weeks.push(w);
      }
      const tab = (k, label) => `<button type="button" data-filter="${k}" aria-pressed="${filter === k}">${label}<b>${counts[k]}</b></button>`;
      body = `<div class="wr-top">${summaryHtml(all)}</div>
        <div class="wr-list-head"><div><p>YOUR WEEKS</p><h2>Every trading week</h2></div>
          <div class="wr-tools"><div class="wr-tabs" role="group" aria-label="Filter weeks">${tab("all", "All")}${tab("todo", "To review")}${tab("done", "Reviewed")}</div><button class="wr-refresh" data-recheck type="button" title="Refresh">↻</button></div></div>
        ${groups.length ? groups.map((g) => {
          const tot = g.weeks.reduce((a, w) => a + w.s.total, 0);
          const n = g.weeks.reduce((a, w) => a + w.s.count, 0);
          return `<section class="wr-month"><div class="wr-month-head"><h3>${esc(g.key)}</h3><span>${n} trade${n === 1 ? "" : "s"} · <b class="${tot > 0.004 ? "up" : tot < -0.004 ? "down" : ""}">${esc(money(tot))}</b></span></div>
            <div class="wr-list">${g.weeks.map((w) => cardHtml(w, w.ws === openWeek)).join("")}</div></section>`;
        }).join("") : `<div class="wr-loading">${filter === "todo" ? "Nothing waiting. Every trading week is reviewed. ✓" : "No reviewed weeks yet. Start with the one at the top."}</div>`}
        ${filtered.length > 8 ? `<button type="button" class="wr-done wr-more" data-more>${showAll ? "Show fewer weeks" : `Show all ${filtered.length} weeks`}</button>` : ""}`;
    }
    page.innerHTML = `<header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Weekly review</h1></div></header><div class="goals-content wr-content">${body}</div>`;
    hydrateImages(page);
    if (pendingScroll && state.status === "ready") {
      const ws = pendingScroll; pendingScroll = "";
      requestAnimationFrame(() => document.querySelector(`.wr-card[data-week="${ws}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" }));
    }
  }

  function openCard(ws) {
    flushAll();
    openWeek = ws;
    render();
    const card = document.querySelector(`.wr-card[data-week="${ws}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function flushAll() {
    for (const [ws, t] of timers) {
      clearTimeout(t);
      const card = document.querySelector(`.wr-card[data-week="${ws}"]`);
      if (card) saveReview(ws, card);
    }
  }

  function onInput(e) {
    const card = e.target.closest(".wr-card.open");
    if (card && e.target.matches("textarea")) queueSave(card.dataset.week, card);
  }

  function onClick(e) {
    const t = e.target;
    if (t.closest("[data-recheck]")) { load(); return; }
    if (t.closest("[data-more]")) { showAll = !showAll; render(); return; }
    const gw = t.closest("[data-go-week]");
    if (gw) {
      const target = gw.dataset.goWeek;
      const all = weeks();
      const visible = all.filter((w) => filter === "all" || (filter === "todo" ? w.list.length && !isDone(w.ws) : isDone(w.ws)));
      if (!visible.some((w) => w.ws === target)) filter = "all";
      const idx = (filter === "all" ? all : visible).findIndex((w) => w.ws === target);
      if (idx >= 8) showAll = true;
      openCard(target);
      return;
    }
    const go = t.closest("[data-go]");
    if (go) { openCard(go.dataset.go); return; }
    if (t.closest("[data-copy-sql]")) {
      const note = document.querySelector(".wr-copied");
      navigator.clipboard?.writeText(SETUP_SQL).then(() => { note.textContent = "Copied ✓ Paste it in the SQL editor and press Run."; }, () => { document.querySelector(".wr-sql").open = true; note.textContent = "Select the code below and copy it."; });
      return;
    }
    const f0 = t.closest("[data-filter]");
    if (f0) { flushAll(); filter = f0.dataset.filter; render(); return; }
    const card = t.closest(".wr-card");
    if (!card || card.classList.contains("wr-setup")) return;
    const ws = card.dataset.week;

    if (t.closest("[data-add-chart]")) {
      uploader = uploader?.ws === ws ? null : { ws, day: defaultDay(ws), target: "analysis", files: [], busy: "", error: "" };
      rerenderCard(card);
      return;
    }
    if (uploader?.ws === ws) {
      const d = t.closest("[data-up-day]");
      if (d) { uploader.day = d.dataset.upDay; uploader.target = "analysis"; rerenderCard(card); return; }
      const tg = t.closest("[data-up-target]");
      if (tg) { uploader.target = tg.dataset.upTarget === "analysis" ? "analysis" : tg.dataset.upTarget; rerenderCard(card); return; }
      const rm = t.closest("[data-up-remove]");
      if (rm) { uploader.files.splice(Number(rm.dataset.upRemove), 1); rerenderCard(card); return; }
      if (t.closest("[data-up-cancel]")) { uploader = null; rerenderCard(card); return; }
      if (t.closest("[data-up-save]")) { uploadCharts(); return; }
      if (t.closest("[data-uploader]")) return;
    }
    const fcBtn = t.closest("[data-fc]");
    if (fcBtn) { saveFocusCheck(ws, focusChecks[ws] === fcBtn.dataset.fc ? "" : fcBtn.dataset.fc, card); return; }
    const delBtn = t.closest("[data-del-chart]");
    if (delBtn) { confirmDel = confirmDel === delBtn.dataset.delChart ? "" : delBtn.dataset.delChart; rerenderCard(card); return; }
    if (t.closest("[data-del-no]")) { confirmDel = ""; rerenderCard(card); return; }
    const delYes = t.closest("[data-del-yes]");
    if (delYes) { deleteChart(delYes.dataset.delYes, card); return; }
    if (t.closest(".wr-shot-confirm")) return;
    const shot = t.closest("[data-shot]");
    if (shot) { openLightbox(ws, Number(shot.dataset.shot)); return; }
    const sug = t.closest("[data-sug]");
    if (sug) {
      const ta = card.querySelector(`[name="${sug.dataset.sug}"]`);
      const text = sug.dataset.text;
      const lines = ta.value.split("\n").map((l) => l.replace(/^•\s*/, "").trim());
      if (!lines.includes(text)) ta.value = (ta.value.trim() ? `${ta.value.trim()}\n` : "") + `• ${text}`;
      sug.classList.add("used");
      queueSave(ws, card, 300);
      return;
    }
    const rate = t.closest("[data-rate]");
    if (rate) {
      const group = card.querySelector("[data-rating]");
      const n = Number(rate.dataset.rate);
      const next = Number(group.dataset.rating) === n ? 0 : n;
      group.dataset.rating = String(next);
      group.querySelectorAll("[data-rate]").forEach((b) => b.setAttribute("aria-checked", String(Number(b.dataset.rate) <= next)));
      group.querySelector("em").textContent = ["Tap to rate", "Poor", "Weak", "OK", "Good", "Excellent"][next];
      queueSave(ws, card, 200);
      return;
    }
    const row = t.closest("[data-trade]");
    if (row && t.closest("[data-rules]")) {
      const tr = state.trades.find((x) => String(x.id) === row.dataset.trade);
      updateTrade(row.dataset.trade, { rules_followed: tr?.rules_followed === false }, card);
      return;
    }
    if (row && t.closest("[data-tags-toggle]")) {
      const id = row.dataset.trade;
      if (tagsOpen.has(id)) tagsOpen.delete(id); else tagsOpen.add(id);
      rerenderCard(card);
      return;
    }
    const filt = t.closest("[data-filter]");
    if (filt) { filter = filt.dataset.filter; render(); return; }
    const tagBtn = t.closest("[data-tag]");
    if (row && tagBtn) {
      const tr = state.trades.find((x) => String(x.id) === row.dataset.trade);
      const tags = tagsOf(tr || {});
      const tag = tagBtn.dataset.tag;
      const next = tags.includes(tag) ? tags.filter((x) => x !== tag) : [...tags, tag];
      updateTrade(row.dataset.trade, { mistakes: next }, card);
      return;
    }
    if (t.closest("[data-close]")) { flushAll(); openWeek = ""; render(); return; }
    if (t.closest("[data-open]")) { openCard(ws); return; }
    if (t.closest(".wr-head")) { if (card.classList.contains("open")) { flushAll(); openWeek = ""; render(); } else openCard(ws); }
  }

  /* ---------- navigation ---------- */
  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4.5" width="16" height="15.5" rx="3"/><path d="M8 3v3M16 3v3M4 9.5h16M8.5 14.5l2.2 2.2 4.8-4.8"/></svg>';
  function deactivate(e) {
    if (tradeChartsAdded && e?.currentTarget && /Calendar|Trade log/i.test(e.currentTarget.textContent || "")) {
      // the calendar keeps its own copy of trade charts: reload once so the new ones show
      e.preventDefault(); e.stopImmediatePropagation();
      flushAll();
      tradeChartsAdded = false;
      setTimeout(() => location.reload(), 150);
      return;
    }
    flushAll();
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
  // Other pages (Monthly report) can open a specific week: greensJournalOpenWeeklyReview("2026-12-14")
  window.greensJournalOpenWeeklyReview = (ws) => {
    if (typeof ws === "string" && ws) { openWeek = ws; pendingScroll = ws; }
    show();
  };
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
  window.addEventListener("beforeunload", flushAll);

  /* ---------- weekend reminder ---------- */
  async function maybeRemind() {
    if (!client() || !document.querySelector(".sidebar")) return;
    const now = new Date();
    const dow = now.getDay();
    if (!(dow === 6 || dow === 0 || dow === 1 || (dow === 5 && now.getHours() >= 16))) return;
    try { if (sessionStorage.getItem(REMIND_KEY)) return; } catch { /* ignore */ }
    const target = dow === 1 ? lastWeek() : thisWeek();
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) return;
      const [tr, rv] = await Promise.all([
        client().from("trades").select("id", { count: "exact", head: true }).gte("trade_date", target).lte("trade_date", addDays(target, 6)),
        client().from(TABLE).select("worked,stop_doing,focus").eq("week_start", target).limit(1),
      ]);
      const done = rv.data?.[0] && (rv.data[0].worked || rv.data[0].stop_doing || rv.data[0].focus);
      if (rv.error || !tr.count || done) return;
      sessionStorage.setItem(REMIND_KEY, "1");
    } catch { return; }
    const el = document.createElement("div");
    el.className = "goals-toast backup-toast backup-reminder wr-reminder";
    el.innerHTML = `<span>🗓</span><div><strong>Time for your weekly review</strong><small>${esc(weekLabel(target))} · about 3 minutes</small></div><button type="button" class="backup-reminder-go">Review</button><button type="button" class="backup-reminder-close" aria-label="Dismiss">×</button>`;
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
