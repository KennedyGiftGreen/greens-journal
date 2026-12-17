/* Greens Journal — Capital page layout
   Fills the empty space under "Capital history" with a funding summary:
   totals, and a bar showing how much each deposit contributed.
   Built from the entries already on the page; it never changes your data. */
(() => {
  const PALETTE = ["#059669", "#c9a24b", "#0ea5e9", "#8b5cf6", "#f97316", "#64748b"];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const money = (v) => `${v < 0 ? "−" : ""}${Math.abs(v).toLocaleString("en-US", { style: "currency", currency: "USD" })}`;

  function entries() {
    return [...document.querySelectorAll(".capital-history .capital-list > div:not(.capital-empty)")].map((row) => {
      const kind = row.querySelector("span")?.className || "";
      const name = row.querySelector("div strong")?.textContent.trim() || row.querySelector("div")?.firstChild?.textContent?.trim() || "Entry";
      const date = row.querySelector("div small")?.textContent.trim() || "";
      const raw = row.querySelector("b")?.textContent || "0";
      let amount = parseFloat(raw.replace(/[^0-9.\-]/g, "")) || 0;
      if (/withdraw/i.test(kind) || raw.trim().startsWith("-") || raw.trim().startsWith("−")) amount = -Math.abs(amount);
      return { name, date, amount };
    });
  }

  function render() {
    const card = document.querySelector(".capital-history");
    if (!card) return;
    const list = entries();
    let foot = card.querySelector(".gj-cap-foot");
    if (!list.length) { foot?.remove(); return; }
    const deps = list.filter((e) => e.amount > 0);
    const wds = list.filter((e) => e.amount < 0);
    const totalIn = deps.reduce((s, e) => s + e.amount, 0);
    const totalOut = wds.reduce((s, e) => s - e.amount, 0);
    const largest = deps.reduce((a, e) => (e.amount > (a?.amount || 0) ? e : a), null);
    const first = list[list.length - 1];
    const ordered = [...deps].reverse(); // oldest first
    const bar = ordered.map((e, i) => `<i style="flex:${e.amount};background:${PALETTE[i % PALETTE.length]}" title="${esc(e.name)} · ${esc(money(e.amount))}"></i>`).join("");
    const legend = ordered.map((e, i) => `<li><i style="background:${PALETTE[i % PALETTE.length]}"></i><span>${esc(e.name)}</span><b>${esc(money(e.amount))}</b><small>${totalIn ? Math.round((e.amount / totalIn) * 100) : 0}%</small></li>`).join("");
    const html = `
      <div class="gj-cap-head"><p>FUNDING SUMMARY</p></div>
      <div class="gj-cap-stats">
        <div><span>Total in</span><strong class="up">${esc(money(totalIn))}</strong><small>${deps.length} deposit${deps.length === 1 ? "" : "s"}</small></div>
        <div><span>Total out</span><strong>${esc(money(totalOut))}</strong><small>${wds.length} withdrawal${wds.length === 1 ? "" : "s"}</small></div>
        <div><span>Largest deposit</span><strong>${largest ? esc(money(largest.amount)) : "—"}</strong><small>${largest ? esc(largest.date) : ""}</small></div>
        <div><span>Funded since</span><strong>${esc(first?.date?.replace(/, \d{4}$/, "") || "—")}</strong><small>${esc(first?.date?.match(/\d{4}$/)?.[0] || "")}</small></div>
      </div>
      ${deps.length ? `<div class="gj-cap-bar" role="img" aria-label="Share of each deposit">${bar}</div><ul class="gj-cap-legend">${legend}</ul>` : ""}`;
    if (!foot) { foot = document.createElement("div"); foot.className = "gj-cap-foot"; card.appendChild(foot); }
    if (foot._sig !== html) { foot.innerHTML = html; foot._sig = html; }
  }

  let queued = false;
  new MutationObserver((muts) => {
    if (queued) return;
    if (muts.every((m) => m.target.closest?.(".gj-cap-foot"))) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; render(); });
  }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  render();
})();
