/* Greens Journal — Trade assistant (risk + pre-trade checklist)
   Inside the Log / Edit trade form:
   - Default risk: fills Risk ($) on new trades; R multiple is worked out from P&L ÷ risk
   - Position-size calculator: entry + stop + risk → lots, one tap fills Quantity
   - Pre-trade checklist: tick the rules you actually followed. "Rules followed" is set to
     Yes only when every box is ticked, so your rules-vs-results stats are honest.
   Settings (default risk, $ per point, your checklist) are saved to your account.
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
    "Risk at or below my default risk",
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

  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v) => `${v < 0 ? "−" : ""}$${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const num = (v) => { const n = parseFloat(String(v ?? "").replace(/[^0-9.\-]/g, "")); return Number.isFinite(n) ? n : null; };
  const symKey = (s) => String(s || "").trim().toUpperCase();

  let settings = { risk: { amount: 0, step: 0.01, perPoint: {} }, checklist: { rules: DEFAULT_RULES.slice(), enabled: true } };
  let tableReady = null; // null unknown, true/false
  let editingId = null;
  let formState = null; // per open modal
  let pending = null; // save in flight

  /* ---------- settings ---------- */
  async function loadSettings() {
    try {
      const { data } = await client().auth.getSession();
      const m = data?.session?.user?.user_metadata || {};
      if (m.gj_risk) settings.risk = { amount: 0, step: 0.01, perPoint: {}, ...m.gj_risk };
      if (m.gj_checklist) settings.checklist = { enabled: true, rules: DEFAULT_RULES.slice(), ...m.gj_checklist };
    } catch { /* ignore */ }
  }
  async function saveSettings() {
    const { error } = await client().auth.updateUser({ data: { gj_risk: settings.risk, gj_checklist: settings.checklist } });
    if (error) throw error;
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
  function setField(input, value) {
    if (!input) return;
    setter.call(input, value === null || value === undefined ? "" : String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const isNew = () => /log a trade|new journal entry/i.test(modal()?.querySelector("header")?.textContent || "");
  function rulesToggle() { return modal()?.querySelector(".rule-check button.yes, .rule-check button.no"); }
  function setRulesFollowed(yes) {
    const b = rulesToggle();
    if (!b) return;
    if (b.classList.contains("yes") !== yes) b.click();
  }

  /* ---------- R multiple ---------- */
  function updateR() {
    const fs = formState;
    const pnl = num(field("Gross P")?.value), fees = num(field("Fees")?.value) || 0, risk = num(field("Risk")?.value);
    const rIn = field("R multiple");
    if (!rIn) return;
    const auto = fs?.rAuto;
    if (rIn.value && !auto) return; // you typed your own R: leave it
    if (pnl === null || !risk || risk <= 0) { if (auto && rIn.value) { setField(rIn, ""); fs.rAuto = true; } return; }
    const r = Math.round(((pnl - fees) / risk) * 100) / 100;
    if (num(rIn.value) !== r) setField(rIn, r);
    fs.rAuto = true;
    const note = modal()?.querySelector(".ta-r-note");
    if (note) note.textContent = `R = (${money(pnl)} − ${money(fees)}) ÷ ${money(risk)} = ${r}R`;
  }

  /* ---------- panel ---------- */
  function panelHtml() {
    const s = settings;
    const sym = symKey(field("Symbol")?.value);
    const pp = s.risk.perPoint[sym] ?? "";
    const rules = s.checklist.rules;
    const checks = formState.checks;
    const allTicked = rules.length && rules.every((r) => checks[r]);
    const riskIn = num(field("Risk")?.value);
    return `
      <div class="ta-head"><div><p>TRADE ASSISTANT</p><h3>Risk, size &amp; checklist</h3></div><button type="button" class="ta-settings-btn" data-ta="settings">⚙ Settings</button></div>
      <div class="ta-grid">
        <section class="ta-card">
          <h4>📐 Position size</h4>
          <div class="ta-calc">
            <label>Entry<input type="text" inputmode="decimal" data-ta-in="entry" value="${esc(field("Entry")?.value || "")}" placeholder="Entry price"></label>
            <label>Stop<input type="text" inputmode="decimal" data-ta-in="stop" value="${esc(formState.stop || "")}" placeholder="Stop price"></label>
            <label>Risk $<input type="text" inputmode="decimal" data-ta-in="risk" value="${riskIn ?? ""}" placeholder="${s.risk.amount ? s.risk.amount : "e.g. 25"}"></label>
            <label title="How many dollars 1 lot / contract makes per 1.0 point move on ${esc(sym || "this symbol")}">$ per point (1 lot)<input type="text" inputmode="decimal" data-ta-in="pp" value="${esc(pp)}" placeholder="e.g. 1"></label>
          </div>
          <div class="ta-size" data-ta-size></div>
          ${!isNew() && !riskIn && s.risk.amount ? `<button type="button" class="ta-chip" data-ta="use-default">Use default risk ${money(s.risk.amount)}</button>` : ""}
          <small class="ta-r-note"></small>
        </section>
        <section class="ta-card ta-check ${allTicked ? "all" : ""}">
          <h4>✅ Pre-trade checklist <small>${Object.values(checks).filter(Boolean).length}/${rules.length}</small></h4>
          ${rules.length ? `<ul>${rules.map((r, i) => `<li><label><input type="checkbox" data-ta-rule="${i}" ${checks[r] ? "checked" : ""}><span>${esc(r)}</span></label></li>`).join("")}</ul>` : `<p class="ta-muted">Add your rules in ⚙ Settings.</p>`}
          <div class="ta-check-foot">
            <span class="ta-verdict">${formState.touched ? (allTicked ? "✓ Every rule followed: marked “Rules followed”" : "✗ A rule was skipped: marked “Rule broken”") : "Tick what you actually did. It sets “Rules followed” for you."}</span>
            <button type="button" class="ta-link" data-ta="all">${allTicked ? "Clear all" : "Tick all"}</button>
          </div>
          ${tableReady === false ? `<div class="ta-setup">Ticks set “Rules followed” now. To also <strong>save which rules you skipped</strong> for insights, do the one-time setup: <button type="button" class="ta-link" data-ta="setup">Show me how</button></div>` : ""}
        </section>
      </div>`;
  }
  function renderSize() {
    const box = modal()?.querySelector("[data-ta-size]");
    if (!box) return;
    const p = modal().querySelector(".ta-panel");
    const v = (k) => num(p.querySelector(`[data-ta-in="${k}"]`)?.value);
    const entry = v("entry"), stop = v("stop"), risk = v("risk") ?? settings.risk.amount, pp = v("pp");
    if (entry === null || stop === null || !risk) { box.innerHTML = `<span class="ta-muted">Enter entry, stop and risk to get your size.</span>`; return; }
    const dist = Math.abs(entry - stop);
    if (!dist) { box.innerHTML = `<span class="ta-muted">Stop can't equal entry.</span>`; return; }
    if (!pp) { box.innerHTML = `<span>Stop distance <b>${+dist.toFixed(5)} pts</b>. Add “$ per point” to get lots.</span>`; return; }
    const step = settings.risk.step || 0.01;
    const raw = risk / (dist * pp);
    const lots = Math.floor(raw / step + 1e-9) * step;
    const dec = Math.max(0, (String(step).split(".")[1] || "").length);
    const actual = lots * dist * pp;
    box.innerHTML = lots > 0
      ? `<div><span>Stop ${+dist.toFixed(5)} pts</span><strong>${lots.toFixed(dec)} lots</strong><small>Risk at this size ${money(actual)}</small></div><button type="button" class="ta-use" data-ta="use-size" data-lots="${lots.toFixed(dec)}">Use ${lots.toFixed(dec)}</button>`
      : `<span class="ta-warn">Stop too wide for ${money(risk)}: even ${step} lots risks ${money(step * dist * pp)}.</span>`;
  }

  function mountPanel() {
    const m = modal();
    if (!m) return;
    if (m.querySelector(".ta-panel")) return;
    const sections = [...m.querySelectorAll(".form-section")];
    const exec = sections.find((s) => /execution/i.test(s.querySelector("h3")?.textContent || ""));
    const review = sections.find((s) => /review/i.test(s.querySelector("h3")?.textContent || ""));
    const anchor = review || exec;
    if (!anchor) return;
    formState = { checks: {}, touched: false, rAuto: false, stop: "", isNew: isNew(), editingId: isNew() ? null : editingId, loaded: false };
    const panel = document.createElement("div");
    panel.className = "form-section ta-panel";
    anchor.parentNode.insertBefore(panel, anchor);
    // default risk on new trades
    const riskIn = field("Risk");
    if (formState.isNew && riskIn && !riskIn.value && settings.risk.amount > 0) setField(riskIn, settings.risk.amount);
    if (!field("R multiple")?.value) formState.rAuto = true;
    refresh();
    updateR();
    // existing checklist for this trade
    if (formState.editingId && tableReady) {
      const id = formState.editingId;
      client().from(TABLE).select("checks").eq("trade_id", id).maybeSingle().then(({ data }) => {
        if (!data || !formState || formState.editingId !== id) return;
        formState.checks = { ...(data.checks || {}) };
        formState.loaded = true;
        refresh();
      });
    }
    // watch the app's own fields
    ["Gross P", "Fees", "Risk", "Entry", "Symbol"].forEach((n) => {
      const el = field(n);
      if (!el || el.dataset.taBound) return;
      el.dataset.taBound = "1";
      el.addEventListener("input", () => {
        if (n === "Risk") { const p = m.querySelector('[data-ta-in="risk"]'); if (p && document.activeElement !== p) p.value = el.value; }
        if (n === "Entry") { const p = m.querySelector('[data-ta-in="entry"]'); if (p && document.activeElement !== p) p.value = el.value; }
        if (n === "Symbol") { const p = m.querySelector('[data-ta-in="pp"]'); if (p) p.value = settings.risk.perPoint[symKey(el.value)] ?? ""; }
        updateR(); renderSize();
      });
    });
    const rIn = field("R multiple");
    if (rIn && !rIn.dataset.taBound) { rIn.dataset.taBound = "1"; rIn.addEventListener("input", (e) => { if (e.isTrusted) formState.rAuto = !rIn.value; }); }
    panel.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) { e.preventDefault(); e.target.blur(); } });
    panel.addEventListener("input", onPanelInput);
    panel.addEventListener("change", onPanelChange);
    panel.addEventListener("click", onPanelClick);
  }
  function refresh() {
    const p = modal()?.querySelector(".ta-panel");
    if (!p || !formState) return;
    const focus = document.activeElement?.dataset?.taIn;
    const caret = focus ? document.activeElement.selectionStart : null;
    p.innerHTML = panelHtml();
    renderSize();
    updateR();
    if (focus) { const el = p.querySelector(`[data-ta-in="${focus}"]`); el?.focus(); try { el?.setSelectionRange(caret, caret); } catch { /* ignore */ } }
  }

  function onPanelInput(e) {
    const k = e.target.dataset.taIn;
    if (!k) return;
    if (k === "stop") formState.stop = e.target.value;
    if (k === "risk") { setField(field("Risk"), e.target.value); updateR(); }
    if (k === "entry") setField(field("Entry"), e.target.value);
    if (k === "pp") {
      const sym = symKey(field("Symbol")?.value);
      const v = num(e.target.value);
      if (sym) { if (v) settings.risk.perPoint[sym] = v; else delete settings.risk.perPoint[sym]; clearTimeout(onPanelInput.t); onPanelInput.t = setTimeout(() => saveSettings().catch(() => {}), 800); }
    }
    renderSize();
  }
  function onPanelChange(e) {
    const i = e.target.dataset.taRule;
    if (i === undefined) return;
    const rule = settings.checklist.rules[Number(i)];
    formState.checks[rule] = e.target.checked;
    formState.touched = true;
    applyChecklist();
  }
  function applyChecklist() {
    const rules = settings.checklist.rules;
    setRulesFollowed(rules.length > 0 && rules.every((r) => formState.checks[r]));
    refresh();
  }
  function onPanelClick(e) {
    const a = e.target.closest("[data-ta]")?.dataset.ta;
    if (!a) return;
    e.preventDefault();
    if (a === "settings") openSettings();
    if (a === "setup") openSetup();
    if (a === "use-default") { setField(field("Risk"), settings.risk.amount); refresh(); }
    if (a === "use-size") { setField(field("Quantity"), e.target.closest("[data-lots]").dataset.lots); flash(field("Quantity")); }
    if (a === "all") {
      const rules = settings.checklist.rules;
      const all = rules.every((r) => formState.checks[r]);
      rules.forEach((r) => { formState.checks[r] = !all; });
      formState.touched = true;
      applyChecklist();
    }
  }
  function flash(el) { if (!el) return; el.classList.add("ta-flash"); setTimeout(() => el.classList.remove("ta-flash"), 900); }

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
      symbol: field("Symbol")?.value,
      pnl: num(field("Gross P")?.value),
      at: Date.now(),
    };
  }, true);

  // cancelling (or closing with ×) after a failed save must not save ticks
  document.addEventListener("click", (e) => {
    if (e.target.closest?.(".trade-modal .cancel-button, .trade-modal header button")) pending = null;
  }, true);

  async function finishPending() {
    const p = pending;
    pending = null;
    if (!p || !p.touched || !(await checkTable())) return;
    let id = p.editingId;
    if (p.isNew) {
      const { data } = await client().from("trades").select("id,trade_date,symbol,pnl,created_at").eq("trade_date", p.date).order("id", { ascending: false }).limit(5);
      const hit = (data || []).find((t) => (p.pnl === null || Math.abs(Number(t.pnl) - p.pnl) < 0.005) && (!t.created_at || new Date(t.created_at).getTime() > p.at - 60000));
      id = hit?.id;
    }
    if (!id) return;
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

  /* ---------- settings modal ---------- */
  async function tradesWithoutRisk() {
    const { data } = await client().from("trades").select("id,pnl,fees,risk_amount,r_multiple").is("risk_amount", null).limit(10000);
    return data || [];
  }
  function openSettings() {
    document.querySelector(".ta-modal")?.remove();
    const s = JSON.parse(JSON.stringify(settings));
    const wrap = document.createElement("div");
    wrap.className = "gj-guard-modal ta-modal";
    const symbols = new Set(Object.keys(s.risk.perPoint));
    const curSym = symKey(field("Symbol")?.value);
    if (curSym) symbols.add(curSym);
    const draw = () => {
      wrap.innerHTML = `<div class="gj-guard-dialog ta-dialog" role="dialog" aria-modal="true" aria-label="Risk and checklist settings">
        <header><div><p>TRADE ASSISTANT</p><h2>Risk &amp; checklist</h2></div><button type="button" class="gj-guard-close" data-x aria-label="Close">×</button></header>
        <div class="gj-guard-body">
          <div class="gj-guard-fields ta-two">
            <label>Default risk per trade<span class="gj-guard-input"><i>$</i><input type="number" min="0" step="1" data-s="amount" value="${s.risk.amount || ""}" placeholder="e.g. 25"></span><small>Filled into Risk ($) on every new trade.</small></label>
            <label>Lot size step<span class="gj-guard-input"><i>#</i><input type="number" min="0.001" step="0.01" data-s="step" value="${s.risk.step || 0.01}"></span><small>Smallest size your broker allows, e.g. 0.01.</small></label>
          </div>
          <h4 class="ta-sub">$ per point for 1 lot</h4>
          <p class="ta-muted">How much 1 lot gains or loses when price moves 1.0 point. Check your broker's contract spec (MT5: right-click the symbol → Specification).</p>
          <div class="ta-pp">${[...symbols].map((sym) => `<label>${esc(sym)}<span class="gj-guard-input"><i>$</i><input type="number" min="0" step="0.01" data-pp="${esc(sym)}" value="${s.risk.perPoint[sym] ?? ""}"></span></label>`).join("") || `<p class="ta-muted">Open this from a trade with a symbol to add one.</p>`}</div>
          <h4 class="ta-sub">Your pre-trade checklist</h4>
          <ul class="ta-rules">${s.checklist.rules.map((r, i) => `<li><span>${i + 1}</span><input type="text" data-rule="${i}" value="${esc(r)}"><button type="button" data-up="${i}" title="Move up" ${i ? "" : "disabled"}>↑</button><button type="button" data-del="${i}" title="Remove">×</button></li>`).join("")}</ul>
          <button type="button" class="ta-link" data-add>+ Add a rule</button>
          <div class="ta-backfill" data-backfill></div>
        </div>
        <footer><span class="gj-guard-status" aria-live="polite"></span><button type="button" class="gj-guard-clear" data-x>Cancel</button><button type="button" class="gj-guard-save" data-save>Save settings</button></footer>
      </div>`;
      backfillBox();
    };
    const read = () => {
      s.risk.amount = Math.max(0, num(wrap.querySelector('[data-s="amount"]').value) || 0);
      s.risk.step = Math.max(0.001, num(wrap.querySelector('[data-s="step"]').value) || 0.01);
      wrap.querySelectorAll("[data-pp]").forEach((el) => { const v = num(el.value); if (v) s.risk.perPoint[el.dataset.pp] = v; else delete s.risk.perPoint[el.dataset.pp]; });
      s.checklist.rules = [...wrap.querySelectorAll("[data-rule]")].map((el) => el.value.trim()).filter(Boolean);
    };
    async function backfillBox() {
      const box = wrap.querySelector("[data-backfill]");
      const amt = num(wrap.querySelector('[data-s="amount"]')?.value);
      if (!box) return;
      if (!amt) { box.innerHTML = ""; return; }
      const list = await tradesWithoutRisk();
      if (!list.length) { box.innerHTML = `<p class="ta-muted">✓ Every trade already has a risk amount.</p>`; return; }
      box.innerHTML = `<div><strong>${list.length} past trade${list.length === 1 ? "" : "s"} have no risk amount.</strong><small>Set them to ${money(amt)} and work out their R, so your R stats cover your whole history. Trades that already have a risk are left alone.</small></div><button type="button" class="ta-use" data-fill>Fill ${list.length} trade${list.length === 1 ? "" : "s"}</button>`;
    }
    wrap.addEventListener("click", async (e) => {
      const t = e.target;
      if (t === wrap || t.closest("[data-x]")) { wrap.remove(); return; }
      if (t.closest("[data-add]")) { read(); s.checklist.rules.push(""); draw(); wrap.querySelector(`[data-rule="${s.checklist.rules.length - 1}"]`)?.focus(); return; }
      const del = t.closest("[data-del]"); if (del) { read(); s.checklist.rules.splice(Number(del.dataset.del), 1); draw(); return; }
      const up = t.closest("[data-up]"); if (up) { read(); const i = Number(up.dataset.up); [s.checklist.rules[i - 1], s.checklist.rules[i]] = [s.checklist.rules[i], s.checklist.rules[i - 1]]; draw(); return; }
      if (t.closest("[data-fill]")) {
        read();
        const btn = t.closest("[data-fill]");
        const box = wrap.querySelector("[data-backfill]");
        if (!btn.dataset.sure) { btn.dataset.sure = "1"; btn.textContent = "Tap again to confirm"; return; }
        btn.disabled = true; btn.textContent = "Filling…";
        const list = await tradesWithoutRisk();
        let done = 0, failed = 0;
        for (const tr of list) {
          const r = Math.round((((Number(tr.pnl) || 0) - (Number(tr.fees) || 0)) / s.risk.amount) * 100) / 100;
          const patch = { risk_amount: s.risk.amount };
          if (tr.r_multiple === null || tr.r_multiple === undefined) patch.r_multiple = r;
          const { error } = await client().from("trades").update(patch).eq("id", tr.id);
          if (error) failed++; else done++;
        }
        box.innerHTML = `<p class="${failed ? "ta-warn" : "ta-ok"}">${failed ? `Filled ${done}, ${failed} failed.` : `✓ Filled ${done} trade${done === 1 ? "" : "s"}.`} Your other pages show the new R values after a refresh.</p>`;
        window.dispatchEvent(new CustomEvent("gj:trades-changed"));
        return;
      }
      if (t.closest("[data-save]")) {
        read();
        const status = wrap.querySelector(".gj-guard-status");
        status.textContent = "Saving…";
        settings = s;
        try { await saveSettings(); status.textContent = "Saved ✓"; setTimeout(() => wrap.remove(), 500); }
        catch (err) { status.textContent = `Couldn't save: ${err.message}`; }
        if (formState) { if (formState.isNew && !num(field("Risk")?.value) && settings.risk.amount) setField(field("Risk"), settings.risk.amount); refresh(); }
      }
    });
    wrap.addEventListener("input", (e) => { if (e.target.dataset.s === "amount") { clearTimeout(wrap._t); wrap._t = setTimeout(backfillBox, 400); } });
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
    if (open && !wasOpen) { await Promise.all([loadSettings(), checkTable().catch(() => false)]); mountPanel(); }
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
