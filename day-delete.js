/* Greens Journal — Delete a trade from the Selected day panel
   Adds a delete button next to "Edit trade →" on each trade in the day panel.
   Tap it, confirm, and the trade is deleted with the app's own delete routine
   (the same one the Trade log uses: it also removes that trade's chart screenshots),
   so the calendar, stats and every page update straight away.
   Then you're brought back to the same day. */
(() => {
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let busy = false;

  function reactKey(el) {
    const k = Object.keys(el).find((x) => x.startsWith("__reactFiber"));
    let f = k ? el[k] : null;
    while (f && f.key == null) f = f.return;
    return f?.key ?? null;
  }
  async function until(fn, timeout = 4000, step = 60) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await wait(step); }
    return null;
  }
  const navButton = (re) => [...document.querySelectorAll(".sidebar nav button")].find((b) => re.test(b.textContent));

  function overlay(text) {
    let o = document.querySelector(".gj-del-overlay");
    if (!text) { o?.remove(); document.documentElement.classList.remove("gj-del-busy"); return; }
    if (!o) { o = document.createElement("div"); o.className = "gj-del-overlay"; document.body.appendChild(o); }
    o.innerHTML = `<div><i></i><span>${esc(text)}</span></div>`;
    document.documentElement.classList.add("gj-del-busy");
  }
  function toast(title, detail, bad = false) {
    const el = document.createElement("div");
    el.className = `goals-toast backup-toast${bad ? " error" : ""}`;
    el.innerHTML = `<span>${bad ? "!" : "✓"}</span><div><strong>${esc(title)}</strong><small>${esc(detail || "")}</small></div>`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 4500);
  }

  async function deleteTrade(id, label) {
    if (busy) return;
    busy = true;
    const dayNum = (document.querySelector(".day-cell.selected > span")?.textContent || "").trim();
    const month = document.querySelector(".calendar-toolbar h2")?.textContent?.trim() || "";
    overlay("Deleting trade…");
    let ok = false;
    try {
      // 1. Open the Trade log (it shows the same month as the calendar)
      navButton(/Trade log/i)?.click();
      const search = await until(() => document.querySelector(".log-toolbar input, .workspace input[placeholder^='Search']"), 1500);
      if (search && search.value) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(search, "");
        search.dispatchEvent(new Event("input", { bubbles: true }));
        await wait(150);
      }
      const row = await until(() => [...document.querySelectorAll(".trade-table-row")].find((r) => String(reactKey(r)) === String(id)));
      if (!row) throw new Error("Couldn't find that trade in the Trade log.");
      // 2. The app's own delete: ⌫ then Confirm
      const del = [...row.querySelectorAll("button")].find((b) => /^Delete /i.test(b.getAttribute("aria-label") || ""));
      if (!del) throw new Error("Delete button not found.");
      del.click();
      const confirm = await until(() => row.isConnected && row.querySelector(".confirm-delete"), 1500);
      if (!confirm) throw new Error("Couldn't confirm the delete.");
      confirm.click();
      ok = !!(await until(() => ![...document.querySelectorAll(".trade-table-row")].some((r) => String(reactKey(r)) === String(id)), 8000));
      if (!ok) throw new Error("The trade wasn't removed. Please try again.");
    } catch (e) {
      toast("Couldn't delete the trade", e.message, true);
    } finally {
      // 3. Back to the calendar, same month and day
      navButton(/Calendar/i)?.click();
      await until(() => document.querySelector(".calendar-toolbar h2"), 1500);
      const h = document.querySelector(".calendar-toolbar h2")?.textContent?.trim();
      if (month && h && h !== month) {
        const [tn, ty] = month.split(" "), [cn, cy] = h.split(" ");
        const diff = (Number(ty) - Number(cy)) * 12 + (MONTHS.indexOf(tn) - MONTHS.indexOf(cn));
        const btns = document.querySelectorAll(".month-controls button");
        for (let i = 0; i < Math.abs(diff); i++) { (diff < 0 ? btns[0] : btns[btns.length - 1])?.click(); await wait(40); }
      }
      if (dayNum) [...document.querySelectorAll(".day-cell:not(.outside)")].find((c) => c.querySelector("span")?.textContent.trim() === dayNum)?.click();
      overlay(null);
      busy = false;
      if (ok) {
        window.dispatchEvent(new CustomEvent("gj:trades-changed"));
        toast("Trade deleted", label);
      }
    }
  }

  function enhance() {
    document.querySelectorAll(".day-trades article").forEach((art) => {
      if (art.querySelector(":scope > .gj-del-wrap")) return;
      const id = reactKey(art);
      if (id == null) return;
      const symbol = art.querySelector(".trade-title strong")?.textContent?.trim() || "Trade";
      const pnl = art.querySelector(".trade-title b")?.textContent?.trim() || "";
      const label = `${symbol} ${pnl}`.trim();
      const wrap = document.createElement("div");
      wrap.className = "gj-del-wrap";
      wrap.innerHTML = `<button type="button" class="gj-del-btn" title="Delete this trade" aria-label="Delete ${esc(label)}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V5.2c0-.7.5-1.2 1.2-1.2h2.6c.7 0 1.2.5 1.2 1.2V7m2.7 0-.7 11.3c-.1 1-.9 1.7-1.9 1.7H9.4c-1 0-1.8-.7-1.9-1.7L6.8 7M10.3 11v5M13.7 11v5"/></svg>Delete</button>`;
      art.appendChild(wrap);
      wrap.addEventListener("click", (e) => {
        e.stopPropagation();
        const t = e.target;
        if (t.closest(".gj-del-btn")) {
          wrap.classList.add("confirming");
          wrap.innerHTML = `<div class="gj-del-confirm" role="alertdialog" aria-label="Confirm delete"><p><strong>Delete ${esc(label)}?</strong><small>Its chart screenshots are deleted too. This can't be undone.</small></p><div><button type="button" class="gj-del-cancel">Cancel</button><button type="button" class="gj-del-go">Delete trade</button></div></div>`;
          wrap.querySelector(".gj-del-go").focus();
        } else if (t.closest(".gj-del-cancel")) {
          wrap.remove();
          enhance();
        } else if (t.closest(".gj-del-go")) {
          deleteTrade(id, label);
        }
      });
    });
  }

  let queued = false;
  new MutationObserver((muts) => {
    if (queued || busy) return;
    if (muts.every((m) => m.target.closest?.(".gj-del-wrap"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; enhance(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  enhance();
})();
