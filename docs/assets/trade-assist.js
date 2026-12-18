/* Greens Journal — Pre-trade checklist (dollars only)
   Inside the Log / Edit trade form:
   - Tick the rules you actually followed. "Rules followed" is set to Yes only when
     every box is ticked, so your rules-vs-results stats are honest.
   - The app's Risk ($) and R multiple boxes are hidden: the journal works in dollars.
     (Anything already saved in them stays saved.)
   Your checklist rules are saved to your account.
   Ticks for each trade are saved in the trade_checklists table (one-time setup). */
(() => {
  const client = () => window.greensJournalSupabase;
  const PROJECT_REF = "lgywsxglwkdsbzwrzpfe";
  const TABLE = "trade_checklists";
  const DEFAULT_RULES = [
    "Traded inside my session window (Silver Bullet / Macro)",
    "Higher-timeframe bias confirmed",
    "Clear entry model (MSS + FVG)",
    "Stop placed before entry",
    "Loss kept within my max loss per trade",
  ];
  const SETUP_SQL = `-- Greens Journal: pre-trade checklist results (run once)
create table if not exists public.trade_checklists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  trade_id bigint not null references public.trades (id) on delete cascade,
  checks jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (trade_id)
);
alter table public.trade_checklists enable row level security;
drop policy if exists "Own checklists: read" on public.trade_checklists;
drop policy if exists "Own checklists: add" on public.trade_checklists;
drop policy if exists "Own checklists: edit" on public.trade_checklists;
drop policy if exists "Own checklists: delete" on public.trade_checklists;
create policy "Own checklists: read" on public.trade_checklists for select using (auth.uid() = user_id);
create policy "Own checklists: add" on public.trade_checklists for insert with check (auth.uid() = user_id);
create policy "Own checklists: edit" on public.trade_checklists for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "Own checklists: delete" on public.trade_checklists for delete using (auth.uid() = user_id);
grant select, insert, update, delete on public.trade_checklists to authenticated;`;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };

  let settings = { checklist: { rules: DEFAULT_RULES.slice(), enabled: true } };
  let tableReady = null;
  let editingId = null;
  let formState = null;
  let pending = null;
  let lessonReady = null; // trades.lesson column exists?

  /* ---------- settings ---------- */
  async function loadSettings() {
    try {
      const { data } = await client().auth.getSession();
      const m = data?.session?.user?.user_metadata || {};
      if (m.gj_checklist) settings.checklist = { enabled: true, rules: DEFAULT_RULES.slice(), ...m.gj_checklist };
    } catch { /* ignore */ }
  }
  async function saveSettings() {
    const { error } = await client().auth.updateUser({ data: { gj_checklist: settings.checklist } });
    if (error) throw error;
  }
  async function checkLesson() {
    if (lessonReady !== null) return lessonReady;
    const { error } = await client().from("trades").select("lesson").limit(1);
    lessonReady = !error;
    return lessonReady;
  }
  async function checkTable() {
    if (tableReady !== null) return tableReady;
    const { error } = await client().from(TABLE).select("id").limit(1);
    tableReady = !error;
    return tableReady;
  }

  /* ---------- form helpers ---------- */
  const modal = () => document.querySelector(".trade-modal");
  function field(name) {
    const m = modal();
    if (!m) return null;
    const label = [...m.querySelectorAll("label")].find((l) => (l.firstChild?.textContent || "").trim().toLowerCase().startsWith(name.toLowerCase()));
    return label?.querySelector("input, select, textarea") || null;
  }
  const isNew = () => /log a trade|new journal entry/i.test(modal()?.querySelector("header")?.textContent || "");
  function setRulesFollowed(yes) {
    const b = modal()?.querySelector(".rule-check button.yes, .rule-check button.no");
    if (b && b.classList.contains("yes") !== yes) b.click();
  }
  function hideRiskFields() {
    ["Risk", "R multiple"].forEach((n) => field(n)?.closest("label")?.classList.add("gj-hidden-field"));
  }

  /* ---------- checklist panel ---------- */
  function panelHtml() {
    const rules = settings.checklist.rules;
    const checks = formState.checks;
    const allTicked = rules.length && rules.every((r) => checks[r]);
    return `
      <div class="ta-head"><div><p>BEFORE YOU SAVE</p><h3>✅ Pre-trade checklist <small>${rules.filter((r) => checks[r]).length}/${rules.length}</small></h3></div><button type="button" class="ta-settings-btn" data-ta="settings">⚙ Edit rules</button></div>
      <div class="ta-card ta-check ${allTicked ? "all" : ""}">
        ${rules.length ? `<ul>${rules.map((r, i) => `<li><label><input type="checkbox" data-ta-rule="${i}" ${checks[r] ? "checked" : ""}><span>${esc(r)}</span></label></li>`).join("")}</ul>` : `<p class="ta-muted">Add your rules with ⚙ Edit rules.</p>`}
        <div class="ta-check-foot">
          <span class="ta-verdict">${formState.touched ? (allTicked ? "✓ Every rule followed: marked “Rules followed”" : "✗ A rule was skipped: marked “Rule broken”") : "Tick what you actually did. It sets “Rules followed” for you."}</span>
          <button type="button" class="ta-link" data-ta="all">${allTicked ? "Clear all" : "Tick all"}</button>
        </div>
        ${tableReady === false ? `<div class="ta-setup">Ticks set “Rules followed” now. To also <strong>save which rules you skipped</strong> for insights, do the one-time setup: <button type="button" class="ta-link" data-ta="setup">Show me how</button></div>` : ""}
      </div>`;
  }
  function refresh() {
    const p = modal()?.querySelector(".ta-panel .ta-inner");
    if (p && formState) p.innerHTML = panelHtml();
  }
  function mountPanel() {
    const m = modal();
    if (!m) return;
    hideRiskFields();
    if (m.querySelector(".ta-panel")) return;
    const review = [...m.querySelectorAll(".form-section")].find((s) => /review/i.test(s.querySelector("h3")?.textContent || ""));
    if (!review) return;
    formState = { checks: {}, touched: false, isNew: isNew(), editingId: isNew() ? null : editingId, loaded: false, lesson: "", lessonStart: "" };
    const panel = document.createElement("div");
    panel.className = "form-section ta-panel";
    panel.innerHTML = `<div class="ta-inner"></div>${lessonReady ? `<label class="ta-lesson"><span class="ta-lesson-head"><b>💡 What would I do differently?</b><small>Most useful on losing trades. Your lessons are collected in Reports.</small></span><textarea rows="2" data-ta-lesson placeholder="e.g. Entered before the FVG retrace. Wait for the candle to close inside the gap."></textarea></label>` : ""}`;
    review.parentNode.insertBefore(panel, review);
    refresh();
    markLoss();
    if (formState.editingId && lessonReady) {
      const id = formState.editingId;
      client().from("trades").select("lesson").eq("id", id).maybeSingle().then(({ data }) => {
        const ta = panel.querySelector("[data-ta-lesson]");
        if (!data || !ta || !formState || formState.editingId !== id || ta.value) return;
        ta.value = data.lesson || "";
        formState.lesson = formState.lessonStart = ta.value;
        grow(ta);
      });
    }
    panel.addEventListener("input", (e) => {
      if (!e.target.matches("[data-ta-lesson]") || !formState) return;
      formState.lesson = e.target.value;
      grow(e.target);
    });
    if (formState.editingId && tableReady) {
      const id = formState.editingId;
      client().from(TABLE).select("checks").eq("trade_id", id).maybeSingle().then(({ data }) => {
        if (!data || !formState || formState.editingId !== id) return;
        formState.checks = { ...(data.checks || {}) };
        formState.loaded = true;
        refresh();
      });
    }
    panel.addEventListener("change", (e) => {
      const i = e.target.dataset.taRule;
      if (i === undefined) return;
      formState.checks[settings.checklist.rules[Number(i)]] = e.target.checked;
      formState.touched = true;
      applyChecklist();
    });
    panel.addEventListener("click", (e) => {
      const a = e.target.closest("[data-ta]")?.dataset.ta;
      if (!a) return;
      e.preventDefault();
      if (a === "settings") openSettings();
      if (a === "setup") openSetup();
      if (a === "all") {
        const rules = settings.checklist.rules;
        const all = rules.every((r) => formState.checks[r]);
        rules.forEach((r) => { formState.checks[r] = !all; });
        formState.touched = true;
        applyChecklist();
      }
    });
  }
  function grow(el) { el.style.height = "auto"; el.style.height = `${Math.max(56, el.scrollHeight + 2)}px`; }
  function markLoss() {
    const box = modal()?.querySelector(".ta-lesson");
    if (!box) return;
    const v = num(field("Gross P")?.value);
    box.classList.toggle("loss", v !== null && v < 0);
  }
  document.addEventListener("input", (e) => { if (e.target.closest?.(".trade-modal")) markLoss(); }, true);
  document.addEventListener("click", (e) => { if (e.target.closest?.(".trade-modal")) setTimeout(markLoss, 0); }, true);
  function applyChecklist() {
    const rules = settings.checklist.rules;
    setRulesFollowed(rules.length > 0 && rules.every((r) => formState.checks[r]));
    refresh();
  }

  /* ---------- saving the ticks with the trade ---------- */
  document.addEventListener("click", (e) => {
    const save = e.target.closest?.(".trade-modal .save-button");
    if (!save || !formState) return;
    pending = {
      touched: formState.touched || formState.loaded,
      checks: { ...formState.checks },
      rules: settings.checklist.rules.slice(),
      isNew: formState.isNew,
      editingId: formState.editingId,
      date: field("Date")?.value,
      pnl: num(field("Gross P")?.value),
      at: Date.now(),
      lesson: (formState.lesson || "").trim(),
      lessonChanged: lessonReady && (formState.lesson || "").trim() !== (formState.lessonStart || "").trim(),
    };
  }, true);

  // cancelling (or closing with ×) after a failed save must not save ticks
  document.addEventListener("click", (e) => {
    if (e.target.closest?.(".trade-modal .cancel-button, .trade-modal header button")) pending = null;
  }, true);

  async function finishPending() {
    const p = pending;
    pending = null;
    if (!p) return;
    const saveTicks = p.touched && (await checkTable());
    if (!saveTicks && !p.lessonChanged) return;
    let id = p.editingId;
    if (p.isNew) {
      const { data } = await client().from("trades").select("id,trade_date,symbol,pnl,created_at").eq("trade_date", p.date).order("id", { ascending: false }).limit(5);
      const hit = (data || []).find((t) => (p.pnl === null || Math.abs(Number(t.pnl) - p.pnl) < 0.005) && (!t.created_at || new Date(t.created_at).getTime() > p.at - 60000));
      id = hit?.id;
    }
    if (!id) return;
    if (p.lessonChanged) {
      const { error } = await client().from("trades").update({ lesson: p.lesson || null }).eq("id", id);
      if (error) console.warn("Lesson save:", error);
      else window.dispatchEvent(new CustomEvent("gj:lessons-changed"));
    }
    if (!saveTicks) return;
    const checks = Object.fromEntries(p.rules.map((r) => [r, !!p.checks[r]]));
    const { error } = await client().from(TABLE).upsert({ trade_id: id, checks, updated_at: new Date().toISOString() }, { onConflict: "trade_id" });
    if (error) console.warn("Checklist save:", error);
    else window.dispatchEvent(new CustomEvent("gj:checklists-changed"));
  }

  // remember which trade is being edited (day panel or trade log)
  function reactKey(el) {
    const k = el && Object.keys(el).find((x) => x.startsWith("__reactFiber"));
    let f = k ? el[k] : null;
    while (f && f.key == null) f = f.return;
    return f?.key ?? null;
  }
  document.addEventListener("click", (e) => {
    const edit = e.target.closest?.(".day-trades .edit-link, .trade-table-row button");
    if (!edit) return;
    if (edit.closest(".trade-table-row") && /delete|confirm/i.test((edit.getAttribute("aria-label") || "") + edit.className)) return;
    const holder = edit.closest(".day-trades article, .trade-table-row");
    editingId = reactKey(holder);
  }, true);
  document.addEventListener("click", (e) => { if (e.target.closest?.(".log-button, .day-panel-head button, .empty-day button")) editingId = null; }, true);

  /* ---------- edit your rules ---------- */
  function openSettings() {
    document.querySelector(".ta-modal")?.remove();
    const rules = settings.checklist.rules.slice();
    const wrap = document.createElement("div");
    wrap.className = "gj-guard-modal ta-modal";
    const draw = () => {
      wrap.innerHTML = `<div class="gj-guard-dialog ta-dialog" role="dialog" aria-modal="true" aria-label="Checklist rules">
        <header><div><p>PRE-TRADE CHECKLIST</p><h2>Your rules</h2></div><button type="button" class="gj-guard-close" data-x aria-label="Close">×</button></header>
        <div class="gj-guard-body">
          <p class="gj-guard-intro">The rules you follow on every trade. Keep each one short and specific, so it's a clear yes or no.</p>
          <ul class="ta-rules">${rules.map((r, i) => `<li><span>${i + 1}</span><input type="text" data-rule="${i}" value="${esc(r)}" placeholder="e.g. Waited for my entry model"><button type="button" data-up="${i}" title="Move up" ${i ? "" : "disabled"}>↑</button><button type="button" data-del="${i}" title="Remove">×</button></li>`).join("")}</ul>
          <button type="button" class="ta-link" data-add>+ Add a rule</button>
        </div>
        <footer><span class="gj-guard-status" aria-live="polite"></span><button type="button" class="gj-guard-clear" data-x>Cancel</button><button type="button" class="gj-guard-save" data-save>Save rules</button></footer>
      </div>`;
    };
    const read = () => { const v = [...wrap.querySelectorAll("[data-rule]")].map((el) => el.value.trim()); rules.splice(0, rules.length, ...v); };
    wrap.addEventListener("click", async (e) => {
      const t = e.target;
      if (t === wrap || t.closest("[data-x]")) { wrap.remove(); return; }
      if (t.closest("[data-add]")) { read(); rules.push(""); draw(); wrap.querySelector(`[data-rule="${rules.length - 1}"]`)?.focus(); return; }
      const del = t.closest("[data-del]"); if (del) { read(); rules.splice(Number(del.dataset.del), 1); draw(); return; }
      const up = t.closest("[data-up]"); if (up) { read(); const i = Number(up.dataset.up); [rules[i - 1], rules[i]] = [rules[i], rules[i - 1]]; draw(); return; }
      if (t.closest("[data-save]")) {
        read();
        const status = wrap.querySelector(".gj-guard-status");
        status.textContent = "Saving…";
        settings.checklist.rules = rules.filter(Boolean);
        try { await saveSettings(); status.textContent = "Saved ✓"; setTimeout(() => wrap.remove(), 500); }
        catch (err) { status.textContent = `Couldn't save: ${err.message}`; }
        if (formState) { if (formState.touched) applyChecklist(); else refresh(); }
      }
    });
    wrap.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) e.preventDefault(); });
    document.body.appendChild(wrap);
    draw();
  }

  function openSetup() {
    document.querySelector(".ta-modal")?.remove();
    const wrap = document.createElement("div");
    wrap.className = "gj-guard-modal ta-modal";
    wrap.innerHTML = `<div class="gj-guard-dialog ta-dialog" role="dialog" aria-modal="true">
      <header><div><p>ONE-TIME SETUP</p><h2>Save your checklist ticks</h2></div><button type="button" class="gj-guard-close" data-x aria-label="Close">×</button></header>
      <div class="gj-guard-body"><p class="gj-guard-intro">This adds one private table to your Greens Journal database so each trade remembers which rules you ticked. It doesn't touch your trades.</p>
        <ol class="wr-steps"><li>Open your <a href="https://supabase.com/dashboard/project/${PROJECT_REF}/sql/new" target="_blank" rel="noopener">Supabase SQL editor ↗</a>.</li><li>Click <strong>Copy setup code</strong>, paste it in and press <strong>Run</strong>.</li><li>Come back and click <strong>Check again</strong>.</li></ol>
        <details class="wr-sql"><summary>Show the setup code</summary><pre>${esc(SETUP_SQL)}</pre></details></div>
      <footer><span class="gj-guard-status" aria-live="polite"></span><button type="button" class="gj-guard-clear" data-copy>Copy setup code</button><button type="button" class="gj-guard-save" data-check>Check again</button></footer></div>`;
    wrap.addEventListener("click", async (e) => {
      const st = wrap.querySelector(".gj-guard-status");
      if (e.target === wrap || e.target.closest("[data-x]")) wrap.remove();
      if (e.target.closest("[data-copy]")) navigator.clipboard?.writeText(SETUP_SQL).then(() => { st.textContent = "Copied ✓"; }, () => { wrap.querySelector(".wr-sql").open = true; });
      if (e.target.closest("[data-check]")) { tableReady = null; st.textContent = (await checkTable()) ? "✓ All set. Ticks will be saved." : "Not found yet. Run the code, then try again."; if (tableReady) { setTimeout(() => wrap.remove(), 900); refresh(); } }
    });
    document.body.appendChild(wrap);
  }

  /* ---------- lifecycle ---------- */
  let wasOpen = false, queued = false;
  async function sync() {
    const open = !!modal();
    if (open && !wasOpen) { await Promise.all([loadSettings(), checkTable().catch(() => false), checkLesson().catch(() => false)]); }
    if (open) mountPanel();
    if (!open && wasOpen) {
      formState = null;
      if (pending) setTimeout(finishPending, 500);
    }
    wasOpen = open;
  }
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".ta-panel, .ta-modal"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });

  window.greensJournalTradeAssist = { openSettings, checkTable: () => { tableReady = null; return checkTable(); }, rules: () => settings.checklist.rules.slice(), TABLE };
})();
