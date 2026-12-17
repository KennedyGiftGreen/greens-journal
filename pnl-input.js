/* Greens Journal — Easier P&L entry
   Adds Win / Loss buttons to the Gross P&L box in the trade form.
   Type the amount as a plain number, tap Loss, and it's saved as negative.
   Shortcuts while the P&L box is focused: W = win, L = loss, - also works.
   Number boxes also select their contents when you click them, so you can
   type straight over the "0". */
(() => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;

  function setValue(input, value) {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function enhance(label) {
    const input = label.querySelector("input");
    if (!input || label.dataset.pnlSign) return;
    label.dataset.pnlSign = "true";
    label.classList.add("pnl-field");

    const wrap = document.createElement("div");
    wrap.className = "pnl-input-wrap";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    input.setAttribute("inputmode", "decimal");
    input.setAttribute("placeholder", "Amount");

    const sign = document.createElement("span");
    sign.className = "pnl-sign-prefix";
    sign.setAttribute("aria-hidden", "true");
    wrap.insertBefore(sign, input);

    const toggle = document.createElement("div");
    toggle.className = "pnl-toggle";
    toggle.setAttribute("role", "group");
    toggle.setAttribute("aria-label", "Win or loss");
    toggle.innerHTML = '<button type="button" data-mode="win" title="Win (shortcut: W)">Win</button><button type="button" data-mode="loss" title="Loss (shortcut: L)">Loss</button>';
    label.insertBefore(toggle, label.firstChild.nextSibling);

    let mode = "";
    const amount = () => Math.abs(parseFloat(input.value) || 0);

    function paint() {
      label.classList.toggle("is-win", mode === "win");
      label.classList.toggle("is-loss", mode === "loss");
      sign.textContent = "$";
      toggle.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    }
    function apply() {
      const a = amount();
      if (!mode || !a) return;
      const target = mode === "loss" ? -a : a;
      if (parseFloat(input.value) !== target) setValue(input, String(target));
    }
    function choose(next) {
      mode = next;
      apply();
      paint();
    }
    function syncFromValue() {
      const v = parseFloat(input.value);
      if (v < 0) mode = "loss";
      else if (v > 0 && mode !== "loss") mode = "win";
      paint();
    }

    toggle.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in the box
    toggle.addEventListener("click", (e) => {
      const b = e.target.closest("button[data-mode]");
      if (!b) return;
      e.preventDefault();
      e.stopPropagation();
      choose(b.dataset.mode);
      input.focus();
    });
    input.addEventListener("keydown", (e) => {
      const k = e.key.toLowerCase();
      if (k === "l" || k === "w") { e.preventDefault(); choose(k === "l" ? "loss" : "win"); }
      else if (k === "-" || k === "subtract") { e.preventDefault(); choose(mode === "loss" ? "win" : "loss"); }
      else if (k === "+") { e.preventDefault(); choose("win"); }
      else if (k === "enter") apply();
    });
    input.addEventListener("input", () => { if (parseFloat(input.value) < 0) { mode = "loss"; paint(); } });
    input.addEventListener("blur", apply);
    syncFromValue();
  }

  function selectOnFocus(input) {
    if (input.dataset.selectOnFocus) return;
    input.dataset.selectOnFocus = "true";
    input.addEventListener("focus", () => setTimeout(() => { try { input.select(); } catch { /* ignore */ } }, 0));
  }

  function scan() {
    document.querySelectorAll(".trade-modal label").forEach((label) => {
      const text = (label.firstChild?.textContent || label.textContent || "").trim();
      if (/^Gross P&L/i.test(text)) enhance(label);
    });
    document.querySelectorAll('.trade-modal input[type="number"], .capital-modal input[type="number"]').forEach(selectOnFocus);
  }

  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; scan(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  scan();
})();
