/* Greens Journal — balance synced to your trades
   - Capital: the big number is your live balance = deposits − withdrawals + every logged trade (after fees).
     It moves as soon as you log, edit or delete a trade.
   - "Update balance" is now a confirmation: it opens filled in with the live balance. If your broker shows
     the same, press Confirm. If not, type the broker's number; the gap is shown before you save.
   - A status line tells you whether the balance has been confirmed since your last trade.
   - window.greensJournalBalance.get() gives other add-ons the same numbers (the dashboard uses it).
   It only reads your data; saving still goes through the app's own balance form. */
(() => {
  const client = () => window.greensJournalSupabase;
  let data = null; // { live, snap: {balance, date, created}, lastChange, changedSince, cash, trades }
  let loading = false, lastLoad = 0;

  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v, sign = false) => { const s = Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" }); return v < -0.004 ? `−${s}` : sign && v > 0.004 ? `+${s}` : s; };
  const net = (t) => (Number(t.pnl) || 0) - (Number(t.fees) || 0);
  const cashSign = (c) => (/withdraw|payout|out/i.test(c.type || "") ? -1 : 1) * Math.abs(Number(c.amount) || 0);
  const shortDate = (iso) => new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric", year: new Date(`${iso}T12:00:00`).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  const todayIso = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const same = (a, b) => Math.abs(a - b) < 0.005;

  async function load(force = false) {
    if (!client() || loading) return;
    if (!force && data && Date.now() - lastLoad < 15000) return;
    loading = true;
    try {
      const { data: sess } = await client().auth.getSession();
      if (!sess?.session) { data = null; return; }
      const [tr, ct, sn] = await Promise.all([
        client().from("trades").select("pnl,fees,created_at,updated_at").limit(10000),
        client().from("capital_transactions").select("type,amount,created_at").limit(5000),
        client().from("account_balance_snapshots").select("balance,balance_date,created_at").order("balance_date", { ascending: false }).order("created_at", { ascending: false }).limit(1),
      ]);
      if (tr.error) throw tr.error;
      const trades = tr.data || [], cash = ct.error ? [] : ct.data || [];
      const live = cash.reduce((s, c) => s + cashSign(c), 0) + trades.reduce((s, t) => s + net(t), 0);
      const s = sn.data?.[0];
      const snap = s ? { balance: Number(s.balance) || 0, date: s.balance_date, created: s.created_at } : null;
      const stamps = [...trades.map((t) => t.updated_at || t.created_at), ...cash.map((c) => c.created_at)].filter(Boolean).sort();
      const lastChange = stamps[stamps.length - 1] || null;
      const changedSince = snap ? trades.filter((t) => (t.updated_at || t.created_at) > snap.created).length : trades.length;
      data = { live: Math.round(live * 100) / 100, snap, lastChange, changedSince };
    } catch (e) {
      console.warn("Balance sync:", e);
    } finally {
      loading = false;
      lastLoad = Date.now();
      paint();
      window.dispatchEvent(new CustomEvent("gj:balance-changed", { detail: data }));
    }
  }
  window.greensJournalBalance = { get: () => data, refresh: () => load(true) };

  /* status of the latest confirmation */
  function status() {
    if (!data) return null;
    const { live, snap, changedSince } = data;
    if (!snap) return { cls: "warn", text: "Not confirmed yet. Check your broker and press Confirm balance." };
    const diff = snap.balance - live;
    if (same(diff, 0)) return { cls: "ok", text: `✓ Matches your broker · confirmed ${snap.date === todayIso() ? "today" : shortDate(snap.date)}` };
    if (changedSince > 0) return { cls: "warn", text: `Not confirmed since ${shortDate(snap.date)} (${money(snap.balance)}). ${changedSince} trade${changedSince === 1 ? "" : "s"} logged since, ${money(live - snap.balance, true)}.` };
    return { cls: "bad", text: `Your broker showed ${money(snap.balance)} on ${shortDate(snap.date)}, ${money(diff, true)} vs your journal. A fee, swap or trade may be missing.` };
  }

  /* ---------- Capital banner ---------- */
  function paintBanner() {
    const b = document.querySelector(".balance-banner");
    if (!b) return;
    if (!data) { b.classList.remove("gj-bs"); b.querySelector(".gj-bs-wrap")?.remove(); return; }
    const st = status();
    const html = `<div class="gj-bs-head"><p>CURRENT ACCOUNT BALANCE</p><span>Synced with your trades · deposits + every logged trade</span></div>
      <strong class="gj-bs-big">${esc(money(data.live))}</strong>
      <div class="gj-bs-status ${st.cls}"><small>${esc(st.text)}</small></div>
      <button type="button" class="gj-bs-confirm">${st.cls === "ok" ? "Re-check balance" : "Confirm balance"}</button>`;
    let wrap = b.querySelector(".gj-bs-wrap");
    if (!wrap) { wrap = document.createElement("div"); wrap.className = "gj-bs-wrap"; b.appendChild(wrap); }
    if (wrap._sig !== html) { wrap.innerHTML = html; wrap._sig = html; }
    b.classList.add("gj-bs");
  }
  document.addEventListener("click", (e) => {
    if (!e.target.closest?.(".gj-bs-confirm")) return;
    const own = [...document.querySelectorAll(".balance-banner > button, .balance-history header button")].find((x) => /update balance/i.test(x.textContent));
    own?.click();
  });

  /* ---------- the balance form becomes a confirmation ---------- */
  const setVal = (input, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  function enhanceModal() {
    const m = [...document.querySelectorAll(".capital-modal")].find((x) => x.querySelector("#balance-form-title"));
    if (!m || !data) return;
    const input = m.querySelector('input[type="number"]');
    const form = m.querySelector("form");
    if (!input || !form) return;
    if (!m.dataset.gjBs) {
      m.dataset.gjBs = "1";
      setVal(input, data.live.toFixed(2));
      const title = m.querySelector("#balance-form-title");
      if (title) title.textContent = "Confirm your balance";
      const label = input.closest("label");
      if (label?.firstChild?.nodeType === 3) label.firstChild.textContent = "Balance your broker shows ($)";
      const box = document.createElement("div");
      box.className = "gj-bs-help";
      box.innerHTML = `<div><span>Your journal says</span><strong>${esc(money(data.live))}</strong><small>Deposits + every logged trade</small></div>
        <p>Open your broker and compare. <b>Same amount?</b> Just press Confirm. <b>Different?</b> Type the broker's balance below. The gap usually means a fee, swap or trade that isn't logged.</p>`;
      form.insertBefore(box, form.firstChild);
      const diff = document.createElement("div");
      diff.className = "gj-bs-diff";
      label?.after(diff);
      input.addEventListener("input", () => showDiff(m));
      const save = m.querySelector(".save-button");
      if (save) save.dataset.gjLabel = "1";
      showDiff(m);
    }
  }
  function showDiff(m) {
    const input = m.querySelector('input[type="number"]');
    const out = m.querySelector(".gj-bs-diff");
    const save = m.querySelector(".save-button");
    if (!input || !out || !data) return;
    const v = parseFloat(input.value);
    if (!Number.isFinite(v)) { out.className = "gj-bs-diff"; out.textContent = ""; return; }
    const d = Math.round((v - data.live) * 100) / 100;
    if (same(d, 0)) { out.className = "gj-bs-diff ok"; out.textContent = "✓ Matches your journal"; if (save) save.textContent = "Confirm balance"; }
    else { out.className = "gj-bs-diff warn"; out.textContent = `Broker is ${money(Math.abs(d))} ${d > 0 ? "higher" : "lower"} than your journal. Saving records the broker's number; the difference stays flagged until it's explained.`; if (save) save.textContent = "Save broker balance"; }
  }

  /* ---------- paint + watch ---------- */
  function paint() { paintBanner(); enhanceModal(); }
  let modalOpen = false, queued = false, lastSig = "";
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".gj-bs-wrap, .gj-bs-help, .gj-bs-diff"))) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const open = [...document.querySelectorAll(".capital-modal, .trade-modal")].length > 0;
      if (modalOpen && !open) load(true); // a trade, capital entry or balance was just saved
      modalOpen = open;
      // the app's own banner text changes when a trade, deposit or balance changes: refresh then
      const own = document.querySelector(".balance-banner .balance-gap, .capital-summary");
      const sig = own ? [...document.querySelectorAll(".balance-banner .balance-gap, .capital-summary")].map((e) => e.textContent).join("|") : "";
      if (sig && sig !== lastSig) { if (lastSig) load(true); lastSig = sig; }
      if (document.querySelector(".balance-banner") && !data) load();
      paint();
    });
  }).observe(document.documentElement, { childList: true, subtree: true });
  ["gj:trades-changed", "gj:lessons-changed"].forEach((ev) => window.addEventListener(ev, () => load(true)));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
  load();
})();
